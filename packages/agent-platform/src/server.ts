/**
 * The durable bridge server: the one process that owns a durable storage,
 * serving operations over stdio as newline-delimited JSON. Clients (the pi
 * `durable` router extension, or any host) spawn this process and speak the
 * protocol below; they never open the SQLite file themselves (one writer
 * per storage).
 *
 * Run:
 *   node --experimental-strip-types src/server.ts --storage ./data/bridge.sqlite
 *
 * Protocol (one JSON object per line):
 *   request:  { "id": <n>, "op": "<name>", "args": { ... } }
 *   response: { "id": <n>, "ok": true, "result": <json> }
 *             | { "id": <n>, "ok": false, "error": "<message>" }
 *
 * Requests are handled concurrently; responses carry the request's id.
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
 *
 * `--faux` answers from a scripted in-process model (test/demo mode) and
 * `--no-approvals` disables the gate; production runs use neither.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AssistantEntry, type Harness, type Submission, type TaskId } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Approval, createAgentHarness, entryText, findApprovalRequests } from "./index.ts";
// `./index.ts` does not import this module, so this facade import introduces no cycle.

const context = BACKGROUND_CONTEXT;

interface ProtocolRequest {
    id: number | null;
    op: string;
    args: Record<string, unknown>;
}

export interface DurableServer {
    /** Handle one protocol line; resolves once the response is written. */
    handle(request: string, write: (line: string) => void): Promise<void>;
}

export interface DurableServerOptions {
    /** The model the root conversation runs with, `provider/modelId`. */
    readonly model?: string;
}

export async function createDurableServer(harness: Harness, options: DurableServerOptions = {}): Promise<DurableServer> {
    const [provider, modelId] = parseModel(options.model);
    const root = await harness.root(context, {
        agent: provider === undefined ? undefined : { model: { provider, modelId: modelId! } },
    });
    // Submissions this server admitted, by requestId: the `result` op needs their handles.
    const submissions = new Map<string, Submission>();

    // Ops return values the server JSON-encodes on the way out; an op throws
    // and its message becomes the error response.
    const ops: Record<string, (args: ProtocolRequest["args"]) => Promise<unknown>> = {
        info: async () => ({ server: "durable-bridge", ops: Object.keys(ops) }),
        submit: async (args) => {
            const requestId = expectString(args.requestId, "requestId");
            const content = expectString(args.content, "content");
            const wait = args.wait !== false; // default: the server waits, so plain clients get answers
            const submission = await root.submit({ type: "input", content, requestId }, context);
            submissions.set(requestId, submission);
            if (!wait) return { submissionId: submission.id, status: (await submission.status(context)).status };
            const settled = await submission.wait(context);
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
            const op = ops[parsed.op];
            if (op === undefined) {
                respond({ ok: false, error: `unknown op "${parsed.op}"; ops: ${Object.keys(ops).join(", ")}` });
                return;
            }
            try {
                respond({ ok: true, result: await op(parsed.args ?? {}) });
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
async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    const storage =
        argv.includes("--storage") ? argv[argv.indexOf("--storage") + 1] : join(process.env.HOME ?? ".", ".pi/agent/data/durable-bridge.sqlite");
    const faux = argv.includes("--faux");
    const noApprovals = argv.includes("--no-approvals");
    const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : (faux ? "faux/faux-1" : undefined);
    mkdirSync(dirname(storage), { recursive: true });

    let models: Models | undefined;
    if (faux) {
        const fauxHandle = fauxProvider();
        const built = createModels();
        built.setProvider(fauxHandle.provider);
        fauxHandle.setResponses([
            // Test/demo script: ask for bash (parks on the approval gate), then wrap up;
            // a third, plain answer for a no-tool-call submission.
            fauxAssistantMessage([fauxToolCall("bash", { command: "date" })], { stopReason: "toolUse" }),
            fauxAssistantMessage("The durable agent finished the bash call."),
            fauxAssistantMessage("A directly answered question."),
        ]);
        models = built;
    }

    const { harness } = await createAgentHarness({
        file: storage,
        models,
        approvals: noApprovals ? undefined : {},
        attribution: { name: "durable-bridge", url: "https://example.com" },
    });

    const server = await createDurableServer(harness, { model });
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
