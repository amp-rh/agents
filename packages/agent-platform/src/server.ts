/**
 * The durable bridge server: the one process that owns a durable storage,
 * serving operations over stdio as newline-delimited JSON. Clients (the pi
 * `durable` router extension, or any host) spawn this process and speak the
 * protocol below; they never open the SQLite file themselves (one writer
 * per storage).
 *
 * Run:
 *   node --experimental-strip-types src/server.ts --model openai/gpt-5.2 --storage ./data/bridge.sqlite
 *   node --experimental-strip-types src/server.ts --help
 *
 * Protocol (one JSON object per line):
 *   request:  { "id": <n>, "op": "<name>", "args": { ... }, "token": "<secret>"? }
 *   response: { "id": <n>, "ok": true, "result": <json> }
 *             | { "id": <n>, "ok": false, "error": "<message>" }
 *   update:   { "id": <n>, "update": { "kind": "...", "text"?, "data"? } }
 *             progress notifications of the request with that id, emitted
 *             while a wait:true submit runs: one per entry the conversation
 *             commits (user messages, the answer as it grows, tool results),
 *             before the request's response line
 *   malformed JSON request line → { "id": null, "ok": false, error }
 *
 * Requests are handled concurrently; responses and updates carry the request's id.
 * When the server is started with --token, every request must carry that
 * exact token or it is rejected before the op runs.
 *
 * Ops (the table below is the extension point for new operations):
 *   info              server and op list
 *   submit            { requestId, content, wait? } → admit input; wait: false (or unset client
 *                     default) returns the submission status at once, true waits to settle
 *   result            { requestId } → a submission's outcome without waiting, the answer's text
 *                     once settled ("unknown requestId" until this server admitted it)
 *   approval_requests { } → tool calls parked on the approval gate
 *   decide            { taskId, key, allow, note? } → deliver a decision
 *   status            { } → scheduler state, live tasks, open submissions
 *   usage             { } → session token and cost totals
 *   configure         { model } → reconfigure the conversation's model: "provider/modelId",
 *                     or null to clear (runs then fail no_model until a model is set)
 *
 * Model access is layered and model-agnostic: built-in pi-ai providers by id
 * (`--provider`), custom OpenAI-compatible endpoints from a JSON config
 * (`--models-config`, format in models.ts), or the scripted `--faux` provider
 * for tests. `--no-approvals` disables the gate.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, type AgentChange, type EntryRecord, type Harness, type Submission, type TaskId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    Approval,
    createAgentHarness,
    defaultBridgeStorage,
    entryText,
    findApprovalRequests,
    resolveServerModels,
} from "./index.ts";
// `./index.ts` does not import this module, so this facade import introduces no cycle.

const context = BACKGROUND_CONTEXT;

interface ProtocolRequest {
    id: number | null;
    op: string;
    args: Record<string, unknown>;
    token?: string;
}

export interface DurableServer {
    /** Handle one protocol line; resolves once the response is written. */
    handle(request: string, write: (line: string) => void): Promise<void>;
}

export interface DurableServerOptions {
    /** The model the root conversation runs with, `provider/modelId`. */
    readonly model?: string;
    /** When set, requests without this exact token are rejected. */
    readonly token?: string;
}

export async function createDurableServer(harness: Harness, options: DurableServerOptions = {}): Promise<DurableServer> {
    const [provider, modelId] = parseModel(options.model);
    const root = await harness.root(context, {
        agent: provider === undefined ? undefined : { model: { provider, modelId: modelId! } },
    });
    // Submissions this server admitted, by requestId: the `result` op needs their handles.
    const submissions = new Map<string, Submission>();

    // Ops return values the server JSON-encodes on the way out; an op throws
    // and its message becomes the error response. Each op may also receive a
    // notify callback: progress notifications for its own request id.
    const ops: Record<string, (args: ProtocolRequest["args"], notify: (update: object) => void) => Promise<unknown>> = {
        info: async () => ({ server: "durable-bridge", auth: options.token !== undefined, ops: Object.keys(ops) }),
        submit: async (args, notify) => {
            const requestId = expectString(args.requestId, "requestId");
            const content = expectString(args.content, "content");
            const wait = args.wait !== false; // default: the server waits, so plain clients get answers
            const submission = await root.submit({ type: "input", content, requestId }, context);
            submissions.set(requestId, submission);
            if (!wait) return { submissionId: submission.id, status: (await submission.status(context)).status };
            // Progress streaming (best effort): watch the conversation while the
            // run works and forward each entry it commits as an update notification.
            // Progress commits are deferred, but watches see them at once.
            const watch = await root.watch(context);
            const seen = new Set(watch.value.entries.map((entry) => entry.id));
            watch.start(async (call) => {
                if (call.kind !== "value") return;
                try {
                    for (const entry of call.value.entries) {
                        if (seen.has(entry.id)) continue;
                        seen.add(entry.id);
                        notify(entryUpdate(entry));
                    }
                } catch {
                    // Progress is best effort; the response below is the contract.
                }
            });
            let settled: Awaited<ReturnType<Submission["wait"]>>;
            try {
                settled = await submission.wait(context);
            } finally {
                await watch.stop(); // before the answer entry is committed below, so no duplicate update
            }
            if (settled.status === "done" && settled.type === "input") {
                const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
                return { submissionId: submission.id, status: "done", answer: entryText(answer) };
            }
            return {
                submissionId: submission.id,
                status: settled.status === "unanswered" ? settled.reason : String(settled.status),
                answer: "",
            };
        },
        result: async (args) => {
            // A submitted requestId's outcome, without waiting for it: `status` while open,
            // the settled record (with the answer's text) once done.
            const submission = submissions.get(expectString(args.requestId, "requestId"));
            if (submission === undefined) throw new Error(`unknown requestId (submit it first, or resubmit with the same id)`);
            const record = await submission.status(context);
            if (record.status === "queued" || record.status === "placed") return { status: record.status };
            const settled = await submission.wait(context);
            if (settled.status === "done" && settled.type === "input") {
                const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
                return { status: "done", answer: entryText(answer) };
            }
            return { status: "unanswered", reason: settled.reason };
        },
        approval_requests: async () => {
            const watch = await harness.watchTaskGraph(context);
            try {
                return { requests: findApprovalRequests(watch.value) };
            } finally {
                await watch.stop();
            }
        },
        decide: async (args) => {
            const decision: { allow: boolean; note?: string } = { allow: args.allow === true };
            if (typeof args.note === "string" && args.note !== "") decision.note = args.note;
            const result = await harness.signal(
                expectTaskId(args.taskId, "taskId"),
                Approval,
                expectString(args.key, "key"),
                decision,
                context,
            );
            return { result };
        },
        status: async () => {
            const inspection = await harness.inspect(context);
            return {
                scheduling: inspection.scheduling,
                tasks: inspection.tasks.map((task) => ({
                    id: task.record.id,
                    kind: task.record.kind,
                    conversationId: task.record.conversationId,
                    status: task.record.state.status,
                })),
                submissions: inspection.submissions.map((submission) => ({
                    id: submission.id,
                    requestId: submission.requestId,
                    status: submission.status,
                })),
            };
        },
        usage: async () => ({ result: await harness.usage(context) }),
        configure: async (args) => {
            if (args.model === undefined) throw new Error('"model" is required: "provider/modelId", or null to clear');
            let change: AgentChange; // a given field replaces the stored one
            if (args.model === null) change = { model: null };
            else if (typeof args.model === "string") {
                const [provider, modelId] = parseModel(args.model);
                change = { model: { provider: provider!, modelId: modelId! } };
            } else {
                throw new Error('"model" must be "provider/modelId" or null');
            }
            await root.configure(change, context); // applies to every subsequent run
            return { model: change.model === null ? null : args.model };
        },
    };

    return {
        async handle(request, write) {
            let parsed: ProtocolRequest;
            try {
                parsed = JSON.parse(request) as ProtocolRequest;
            } catch {
                write(line({ id: null, ok: false, error: "malformed JSON request line" }));
                return;
            }
            const respond = (payload: object) => write(line({ id: parsed.id, ...payload }));
            if (options.token !== undefined && parsed.token !== options.token) {
                respond({ ok: false, error: "unauthorized: token missing or wrong" });
                return;
            }
            const op = ops[parsed.op];
            if (op === undefined) {
                respond({ ok: false, error: `unknown op "${parsed.op}"; ops: ${Object.keys(ops).join(", ")}` });
                return;
            }
            try {
                const notify = (update: object) => {
                    if (parsed.id !== null) write(line({ id: parsed.id, update }));
                };
                respond({ ok: true, result: await op(parsed.args ?? {}, notify) });
            } catch (error) {
                respond({ ok: false, error: error instanceof Error ? error.message : String(error) });
            }
        },
    };
}

/** Import cycle note: findApprovalRequests comes via the facade. */

function line(value: object): string {
    return JSON.stringify(value);
}

/**
 * One progress update: an entry the conversation committed while a wait:true
 * submit was running. `text` is present when the entry carries text blocks
 * (the answer as it grows, a tool result); tool results keep their raw `data`.
 * Entry kinds pi-durable commits: "pi.user", "pi.assistant", "pi.tool-result",
 * "pi.system", ...
 */
function entryUpdate(entry: EntryRecord): { kind: string; text?: string; data?: unknown } {
    const update: { kind: string; text?: string; data?: unknown } = { kind: entry.kind };
    const text = entryText(entry);
    if (text !== "") update.text = text;
    if (entry.kind === "pi.tool-result" && entry.data !== undefined) update.data = entry.data;
    return update;
}

function expectString(value: unknown, field: string): string {
    if (typeof value !== "string" || value === "") throw new Error(`"${field}" must be a non-empty string`);
    return value;
}

function expectTaskId(value: unknown, field: string): TaskId {
    if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`"${field}" must be an integer task id`);
    return value as TaskId;
}

/** `"provider/modelId"` into its parts; the id may itself contain slashes. */
function parseModel(model: string | undefined): [string | undefined, string | undefined] {
    if (model === undefined) return [undefined, undefined];
    const slash = model.indexOf("/");
    const provider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    if (slash <= 0 || modelId === "") {
        throw new Error(`--model must be "provider/modelId", got "${model}"`);
    }
    return [provider, modelId];
}

/** Runnable entry (node --experimental-strip-types server.ts ...). */
const USAGE = `durable-bridge server: owns one storage, serves operations over stdio JSON.

  node --experimental-strip-types src/server.ts <flags>

Storage:
  --storage <path>      SQLite file to own (default: <data>/durable-bridge/durable-bridge.sqlite,
                        where <data> is $XDG_DATA_HOME, ~/.local/share, or %APPDATA%)

Model access (combine freely; nothing is called until a run starts):
  --model "p/id"        The root conversation's model, e.g. "openai/gpt-5.2" or
                        "my-gateway/glm-5-3". Required unless --faux.
  --provider <list>     Comma-separated built-in pi-ai provider ids to register, or "all".
                        Each reads its standard env keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, ...).
  --models-config <p>   JSON adding custom endpoints (see packages/agent-platform/src/models.ts
                        for the format): baseUrl, api, apiKeyEnv, models[].
  --faux                Scripted in-process provider (tests/demos only).

Behavior:
  --no-approvals        Run without the approval gate.
  --token <secret>      Require this exact token on every request (the field
                        "token" alongside id/op/args); anything without it is
                        rejected before the op runs. Leave off for dev use.
  --help                This message.

Protocol: one JSON object per line in, one out:
  request  {"id":1,"op":"submit","args":{...},"token":"..."}
  response {"id":1,"ok":true,"result":{...}} | {"id":1,"ok":false,"error":"..."}`;

function flagValue(argv: string[], name: string): string | undefined {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
}

async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    if (argv.includes("--help") || argv.includes("-h")) {
        process.stdout.write(`${USAGE}\n`);
        return;
    }
    const storage = flagValue(argv, "--storage") ?? defaultBridgeStorage();
    const faux = argv.includes("--faux");
    const noApprovals = argv.includes("--no-approvals");
    const token = flagValue(argv, "--token");
    const model = flagValue(argv, "--model") ?? (faux ? "faux/faux-1" : undefined);
    if (model === undefined) {
        console.error("no model configured: pass --model provider/modelId (see --help)");
        process.exit(2);
    }
    mkdirSync(dirname(storage), { recursive: true });

    const providers = flagValue(argv, "--provider")?.split(",").map((id) => id.trim()).filter((id) => id !== "");
    const { models, faux: fauxHandle } = resolveServerModels({
        providers,
        modelsConfig: flagValue(argv, "--models-config"),
        faux,
    });
    if (fauxHandle !== undefined) {
        fauxHandle.setResponses([
            // Test/demo script: ask for bash (parks on the approval gate), then wrap up;
            // a third, plain answer for a no-tool-call submission.
            fauxAssistantMessage([fauxToolCall("bash", { command: "date" })], { stopReason: "toolUse" }),
            fauxAssistantMessage("The durable agent finished the bash call."),
            fauxAssistantMessage("A directly answered question."),
        ]);
    }

    const { harness } = await createAgentHarness({
        file: storage,
        models,
        approvals: noApprovals ? undefined : {},
        attribution: { name: "durable-bridge", url: "https://example.com" },
    });

    const server = await createDurableServer(harness, { model, token });
    const write = (out: string) => process.stdout.write(`${out}\n`);

    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
            const request = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (request.trim() !== "") void server.handle(request, write); // concurrent: a submit never blocks other ops
        }
    });
    const finish = (code: number) => {
        void harness.close(context).finally(() => process.exit(code));
    };
    process.stdin.on("end", () => finish(0));
    process.stdin.on("close", () => finish(0));
    process.stdin.resume();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    });
}
