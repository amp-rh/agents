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
 *   submit            { requestId, content, wait?, conversationId? } → admit input on a conversation
 *                     (default: the reserved root); wait: false (or unset client default) returns the
 *                     submission status at once, true waits to settle
 *   result            { requestId } → a submission's outcome without waiting, the answer's text
 *                     once settled ("unknown requestId" until this server admitted it)
 *   conversations     { order?, limit?, cursor? } → every conversation in the storage, newest first
 *                     (id, parent/owner ancestry), with a backend cursor for the next page
 *   fork              { conversationId?, at? } → create a conversation that inherits the source's
 *                     history (through the newest entry, or the entry id `at`) and model; returns
 *                     its conversationId, usable in submit as conversationId for a separate thread
 *   approval_requests { } → tool calls parked on the approval gate
 *   decide            { taskId, key, allow, note? } → deliver a decision
 *   status            { } → scheduler state, live tasks, open submissions, fault count
 *   usage             { } → session token and cost totals
 *   reports           { clear? } → fault reports the server has seen this run (faulted tasks,
 *                     extension and host errors), newest first, with the error text; clear:true
 *                     empties the list (reports are in-memory only and reset on restart anyway)
 *   configure         { model, conversationId? } → reconfigure a conversation's model:
 *                     "provider/modelId", or null to clear (runs then fail no_model until a model
 *                     is set). Root by default (whole-harness reconfiguration); a conversationId
 *                     re-models that thread alone, its forks unaffected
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
import { AssistantEntry, type Conversation, type ConversationId, type Cursor, type AgentChange, type EntryId, type EntryRecord, type Harness, type Report, type Submission, type TaskId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describeReport, type ReportListener, reportErrorText } from "./report.ts";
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
    /** The server's fault book: what the `reports` op serves. Build one from your harness's `onReport`. */
    readonly reportBook?: ReportBook;
}

/** One fault the server saw, with when it was seen. */
export interface RecordedReport {
    /** `Date.now()` when the reporting harness received the report. */
    readonly at: number;
    readonly report: Report;
}

/** In-flight fault book the server serves through its `reports` op. Embedders wire `onReport` into one. */
export interface ReportBook {
    /** Reports seen this run, oldest first; bounded by its owner. */
    list(): ReadonlyArray<RecordedReport>;
    /** Total reports ever, kept across clears. */
    total(): number;
    /** Drop the list; `total` is unaffected. */
    clear(): void;
}

/** A bounded, timestamped fault book for a harness. */
export function createReportBook(options: { onReport?: ReportListener; limit?: number } = {}): ReportBook & { onReport: ReportListener } {
    const reports: RecordedReport[] = [];
    let total = 0;
    const limit = options.limit ?? 1000;
    return {
        onReport(report) {
            total = total + 1;
            reports.push({ at: Date.now(), report });
            if (reports.length > limit) reports.shift();
        },
        list: () => [...reports],
        total: () => total,
        clear: () => {
            reports.length = 0;
        },
    };
}

export async function createDurableServer(harness: Harness, options: DurableServerOptions = {}): Promise<DurableServer> {
    const [provider, modelId] = parseModel(options.model);
    const root = await harness.root(context, {
        agent: provider === undefined ? undefined : { model: { provider, modelId: modelId! } },
    });
    // Handles this server has handed out, by conversation id: submit/result/fork
    // talk to conversations through them; the root conversation stays cached first.
    const conversations = new Map<number, Conversation>();
    conversations.set(root.id, root);
    // Submissions this server admitted, by requestId: the `result` op needs their handles
    // (and the conversation each was admitted on, to commit the answer where it belongs).
    const submissions = new Map<string, { submission: Submission; conversation: Conversation }>();

    /** The conversation an op's args name: the root by default, a known id, or an error. */
    async function resolveConversation(args: Record<string, unknown>): Promise<Conversation> {
        if (args.conversationId === undefined) return root;
        const id = expectId<ConversationId>(args.conversationId, "conversationId");
        const conversation = conversations.get(id) ?? (await harness.conversation(id, context));
        if (conversation === undefined) throw new Error(`unknown conversationId ${id} (list ids with the conversations op)`);
        conversations.set(id, conversation);
        return conversation;
    }

    /** The newest entry of a conversation, as the default fork point. */
    async function latestEntry(conversation: Conversation): Promise<EntryId> {
        const page = await conversation.entries({}, 1, undefined, context); // newest first
        const entry = page.items[0];
        if (entry === undefined) throw new Error("cannot fork a conversation with no entries");
        return entry.id;
    }

    // Ops return values the server JSON-encodes on the way out; an op throws
    // and its message becomes the error response. Each op may also receive a
    // notify callback: progress notifications for its own request id.
    const ops: Record<string, (args: ProtocolRequest["args"], notify: (update: object) => void) => Promise<unknown>> = {
        info: async () => ({ server: "durable-bridge", auth: options.token !== undefined, ops: Object.keys(ops) }),
        submit: async (args, notify) => {
            const requestId = expectString(args.requestId, "requestId");
            const content = expectString(args.content, "content");
            const wait = args.wait !== false; // default: the server waits, so plain clients get answers
            const conversation = await resolveConversation(args);
            const submission = await conversation.submit({ type: "input", content, requestId }, context);
            submissions.set(requestId, { submission, conversation });
            if (!wait) return { conversationId: conversation.id, submissionId: submission.id, status: (await submission.status(context)).status };
            // Progress streaming (best effort): watch the conversation while the
            // run works and forward each entry it commits as an update notification.
            // Progress commits are deferred, but watches see them at once.
            const watch = await conversation.watch(context);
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
                // Idempotent by construction: settled.answer is a record with a stable
                // id, so every commit of it lands as the same entry row — a later
                // `result` op call re-commits in place and never duplicates the answer.
                const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
                return { conversationId: conversation.id, submissionId: submission.id, status: "done", answer: entryText(answer) };
            }
            return {
                conversationId: conversation.id,
                submissionId: submission.id,
                status: settled.status === "unanswered" ? settled.reason : String(settled.status),
                answer: "",
            };
        },
        result: async (args) => {
            // A submitted requestId's outcome, without waiting for it: `status` while open,
            // the settled record (with the answer's text) once done.
            const admitted = submissions.get(expectString(args.requestId, "requestId"));
            if (admitted === undefined) throw new Error(`unknown requestId (submit it first, or resubmit with the same id)`);
            const { submission, conversation } = admitted;
            const record = await submission.status(context);
            if (record.status === "queued" || record.status === "placed") return { status: record.status };
            const settled = await submission.wait(context);
            if (settled.status === "done" && settled.type === "input") {
                // Idempotent: same settled record id -> same entry row, so polling this
                // op never appends duplicate answers to the conversation.
                const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
                return { status: "done", answer: entryText(answer) };
            }
            return { status: "unanswered", reason: settled.reason };
        },
        conversations: async (args) => {
            // Every conversation in the storage — the durable agent's threads, root first
            // is not guaranteed: this is an id scan. Round-trip `cursor` for more pages.
            const order = args.order === "ascending" ? "ascending" : "descending"; // default: newest first
            const limit = expectOptionalId(args.limit, "limit", 1, 200) ?? 100;
            // A read-only commit: conversation scans live on the storage/Semantics side, reached through `tx`.
            const page = await harness.commit((tx) => tx.scanConversations({ order }, limit, expectCursor(args.cursor)), context);
            return {
                conversations: page.items.map((record) => ({
                    id: record.id,
                    root: record.id === root.id,
                    parent: record.parent,
                    owner: record.owner,
                })),
                cursor: page.next ?? null,
            };
        },
        fork: async (args) => {
            // A new conversation that inherits the source's history (through the newest
            // entry, or the entry `at`) and its model: a separate thread to submit to,
            // leaving the source untouched.
            const source = await resolveConversation(args);
            const at = args.at === undefined ? await latestEntry(source) : expectId<EntryId>(args.at, "at");
            const { model } = await source.agent(context);
            const fork = await source.fork(
                at,
                { ownership: { kind: "ownerless" }, agent: model === undefined ? undefined : { model } },
                context,
            );
            return { conversationId: fork.id, forkedFrom: source.id, at };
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
                faults: options.reportBook?.total() ?? 0,
            };
        },
        usage: async () => ({ result: await harness.usage(context) }),
        reports: async (args) => {
            const book = options.reportBook;
            if (book === undefined) return { reports: [], total: 0, cleared: false };
            const recorded = book.list().map(({ at, report }) => {
                const entries: Record<string, unknown> = {
                    at: new Date(at).toISOString(),
                    kind: report.kind,
                    summary: describeReport(report),
                    error: reportErrorText(report.error),
                };
                for (const [key, value] of Object.entries({
                    task: "task" in report && report.task !== undefined
                        ? { kind: report.task.kind, id: report.task.id, conversationId: report.task.conversationId }
                        : undefined,
                    extension: "extension" in report ? report.extension : undefined,
                    callback: "callback" in report ? report.callback : undefined,
                    conversationId: "conversationId" in report ? report.conversationId : undefined,
                    reason: "reason" in report ? report.reason : undefined,
                    restarts: "restarts" in report ? report.restarts : undefined,
                })) {
                    if (value !== undefined) entries[key] = value;
                }
                return entries;
            });
            recorded.reverse(); // newest first, like the conversations op
            const cleared = args.clear === true;
            if (cleared) book.clear();
            return { reports: recorded, total: book.total(), cleared };
        },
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
            // Root by default — whole-harness reconfiguration; a conversationId
            // re-models that thread alone (its forks inherit at fork time, as ever).
            const conversation = await resolveConversation(args);
            await conversation.configure(change, context); // applies to every subsequent run
            return { model: change.model === null ? null : args.model, conversationId: conversation.id };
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

/** A branded integer id (conversation, entry) from protocol args. */
function expectId<T extends number>(value: unknown, field: string): T {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new Error(`"${field}" must be a positive integer id`);
    }
    return value as T;
}

/** An optional positive integer with bounds; undefined when absent. */
function expectOptionalId(value: unknown, field: string, min: number, max: number): number | undefined {
    if (value === undefined) return undefined;
    const id = expectId(value, field);
    if (id < min || id > max) throw new Error(`"${field}" must be between ${min} and ${max}`);
    return id;
}

/** An opaque conversation-scan cursor (a JSON object from a prior page). */
function expectCursor(value: unknown): Cursor | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error('"cursor" must be the object a prior conversations page returned');
    }
    return value as Cursor;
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
            // then plain answers for the multi-conversation ops (separate threads).
            fauxAssistantMessage([fauxToolCall("bash", { command: "date" })], { stopReason: "toolUse" }),
            fauxAssistantMessage("The durable agent finished the bash call."),
            fauxAssistantMessage("A directly answered question."),
            fauxAssistantMessage("Answered in the first forked thread."),
            fauxAssistantMessage("Answered in the second forked thread."),
            fauxAssistantMessage("Answered back on the root thread."),
            fauxAssistantMessage("Answered on the untouched root thread."), // per-thread configure test
            fauxAssistantMessage("Answered after re-modeling the fork."),
        ]);
    }

    // The fault book: every report the harness emits (faulted tasks, extension and
    // host errors, storage failures) is recorded here in-memory and served by the
    // reports op. Reports reset on restart; storage survives, faults do not.
    const book = createReportBook({ limit: 1000 });
    const { harness } = await createAgentHarness({
        file: storage,
        models,
        approvals: noApprovals ? undefined : {},
        attribution: { name: "durable-bridge", url: "https://example.com" },
        onReport: book.onReport,
    });

    const server = await createDurableServer(harness, { model, token, reportBook: book });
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
