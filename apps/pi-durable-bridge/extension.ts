/**
 * The durable bridge for pi: one visible `durable` router tool over
 * codemode-exposed sub-tools, each spawning-and-sharing one durable server
 * process that owns the storage (one writer per storage; pi never opens the
 * SQLite file). Shipped in every session through the repo's package
 * manifest (`pi install git:github.com/amp-rh/agents.git`, update with
 * `pi update --extensions`); from a checkout, `npm run bridge:install`
 * symlinks it into `~/.pi/agent/extensions/` (reload in a live session
 * with `/reload`).
 *
 * Configuration (environment):
 *   DURABLE_BRIDGE_SERVER   absolute path to the server entry
 *                           (packages/agent-platform/src/server.ts).
 *                           Default: the repo-relative path, for dev via `pi -e`.
 *   DURABLE_BRIDGE_STORAGE  SQLite file the server owns. Default:
 *                           ~/.pi/agent/data/durable-bridge.sqlite
 *   DURABLE_BRIDGE_MODEL    "provider/modelId" the durable agent runs with,
 *                           e.g. "openai/gpt-5.2".
 *   DURABLE_BRIDGE_ARGS     extra raw arguments for the server, space-split
 *                           (e.g. "--faux" to serve scripted answers in tests,
 *                           "--no-approvals" to run without the gate).
 *
 * The protocol is the ops table in the server, and the client for it lives
 * in @your-org/agent-platform (`createDurableBridgeClient`): this extension
 * imports it instead of speaking NDJSON itself. Add a sub-tool here when the
 * server gains an op. Sub-tools are `exposure: "codemode"`: never declared to
 * the model, called by the router via ctx.executeTool(), which validates
 * each sub-tool's arguments as if the model had issued them.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createDurableBridgeClient, type DurableBridgeClient } from "@your-org/agent-platform";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SERVER = process.env.DURABLE_BRIDGE_SERVER ?? resolve(import.meta.dirname, "../../packages/agent-platform/src/server.ts");
const STORAGE = process.env.DURABLE_BRIDGE_STORAGE ?? join(homedir(), ".pi/agent/data/durable-bridge.sqlite");
const MODEL = process.env.DURABLE_BRIDGE_MODEL;
const FAUX = (process.env.DURABLE_BRIDGE_ARGS ?? "").split(" ").includes("--faux");
// One secret per pi process: each server this extension spawns is told it,
// and only requests carrying it are honored (server-side: --token).
const TOKEN = randomBytes(24).toString("hex");

// The server refuses to start without a model (exit 2), and its stderr does
// not reach pi callers — so with neither a model nor --faux, fail each
// operation here, up front, with the fix in the message.
const UNCONFIGURED_MESSAGE =
    'durable bridge is not configured: set DURABLE_BRIDGE_MODEL="provider/modelId" (plus --provider <name> or --models-config <path> in DURABLE_BRIDGE_ARGS) — the server refuses to start without a model; DURABLE_BRIDGE_ARGS="--faux" serves scripted answers without one';

const client: DurableBridgeClient =
    MODEL !== undefined || FAUX
        ? createDurableBridgeClient({
              server: SERVER,
              storage: STORAGE,
              model: MODEL,
              args: process.env.DURABLE_BRIDGE_ARGS,
              token: TOKEN,
          })
        : {
              request: () => Promise.reject(new Error(UNCONFIGURED_MESSAGE)),
              close: () => Promise.resolve(),
          };
const SHORT = 30_000;
const RUN = 600_000; // a submit waits for its whole run, parked approvals included

function pretty(value: unknown): string {
    return JSON.stringify(value, null, 2);
}

export default function (pi: ExtensionAPI) {
    // ---- Sub-tools: exposure "codemode" (callable, never declared to the model) ----

    pi.registerTool({
        name: "durable_submit",
        label: "Durable submit",
        description:
            "Hand a task to the durable agent. Returns immediately with the submission's state (wait: true instead waits for the whole run). Check the outcome with durable_result; if the run parks for approval, unblock it with durable_decide.",
        parameters: Type.Object({
            request_id: Type.String({
                description: "Stable idempotency key. One id per logically distinct task; resending the same id never duplicates the run.",
            }),
            message: Type.String({ description: "What the durable agent should do.", minLength: 1 }),
            conversation_id: Type.Optional(
                Type.Integer({ description: "Conversation to run the task on (id from durable_conversations/durable_fork). Default: the root conversation." }),
            ),
            wait: Type.Optional(Type.Boolean({ description: "Wait for the run to settle instead of returning at once, showing progress while it runs. Default false." })),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params, _signal, onUpdate) {
            const args: Record<string, unknown> = { requestId: params.request_id, content: params.message };
            if (params.conversation_id !== undefined) args.conversationId = params.conversation_id;
            const result = await client.request(
                "submit",
                { ...args, wait: params.wait ?? false },
                {
                    timeoutMs: params.wait === true ? RUN : SHORT,
                    // Progress streaming: entries the conversation commits while the
                    // run works arrive as partial results, the settled record is the final one.
                    onUpdate:
                        params.wait === true && onUpdate !== undefined
                            ? (update) => {
                                  const text = update.text ?? `[${update.kind}]`;
                                  onUpdate({ content: [{ type: "text", text }], details: undefined });
                              }
                            : undefined,
                },
            );
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_result",
        label: "Durable result",
        description: "Fetch the outcome of a task submitted to the durable agent: its state while the run is open, its answer once settled.",
        parameters: Type.Object({
            request_id: Type.String({ description: "The request_id the task was submitted with." }),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const result = await client.request("result", { requestId: params.request_id }, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_approvals",
        label: "Durable approvals",
        description: "List tool calls of the durable agent that are parked, waiting for a person's decision. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("approval_requests", {}, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_decide",
        label: "Durable decide",
        description: "Deliver a person's decision on a parked tool call of the durable agent.",
        parameters: Type.Object({
            task_id: Type.Integer({ description: "Task id from durable_approvals." }),
            key: Type.String({ description: "Request key from durable_approvals." }),
            allow: Type.Boolean({ description: "The decision: true to let the call run, false to block it." }),
            note: Type.Optional(Type.String({ description: "Why, shown to the model with the decision." })),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const args: Record<string, unknown> = { taskId: params.task_id, key: params.key, allow: params.allow };
            if (params.note !== undefined) args.note = params.note;
            const result = await client.request("decide", args, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_status",
        label: "Durable status",
        description: "The durable agent's live runs, parked work, and open submissions. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("status", {}, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_usage",
        label: "Durable usage",
        description: "Token and cost totals of the durable agent's sessions. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("usage", {}, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_reports",
        label: "Durable reports",
        description:
            "Fault reports the durable agent's server has seen this run (faulted tasks, extension and host errors, storage failures). Empty when all is well. Check this when a run settles faulted or the server misbehaves.",
        parameters: Type.Object({
            clear: Type.Optional(Type.Boolean({ description: "Empty the stored list after reading; the running total is kept. Default false." })),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const result = await client.request("reports", { clear: params.clear ?? false }, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_conversations",
        label: "Durable conversations",
        description: "List the durable agent's conversations (its persistent threads), newest first. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("conversations", {}, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_fork",
        label: "Durable fork",
        description:
            "Fork a durable conversation: a new conversation inheriting the source's history and model, running as its own separate thread. The source keeps working untouched.",
        parameters: Type.Object({
            conversation_id: Type.Optional(
                Type.Integer({ description: "Conversation to fork (id from durable_conversations). Default: the root conversation." }),
            ),
            at: Type.Optional(Type.Integer({ description: "Entry id through which history is inherited. Default: the newest entry." })),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const args: Record<string, unknown> = {};
            if (params.conversation_id !== undefined) args.conversationId = params.conversation_id;
            if (params.at !== undefined) args.at = params.at;
            const result = await client.request("fork", args, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    pi.registerTool({
        name: "durable_configure",
        label: "Durable configure",
        description:
            "Reconfigure a durable conversation's model: use this when the configured model is wrong or unavailable (runs answer no_model). model: \"provider/modelId\" to set, or null to clear — clearing leaves the thread without a model, so its runs answer no_model until one is set. Default: the root conversation (every subsequent run); conversation_id: re-model that thread alone. Per-conversation models are pinned at fork time, so this does not retroactively change existing forks.",
        parameters: Type.Object({
            model: Type.Union([Type.String(), Type.Null()], {
                description: 'The new model, e.g. "openai/gpt-5.2"; or null to clear.',
            }),
            conversation_id: Type.Optional(Type.Integer({ description: "Re-model this conversation instead of the root." })),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const args: Record<string, unknown> = { model: params.model };
            if (params.conversation_id !== undefined) args.conversationId = params.conversation_id;
            const result = await client.request("configure", args, { timeoutMs: SHORT });
            return { content: [{ type: "text", text: pretty(result) }], details: undefined };
        },
    });

    // ---- The router: the only tool declared to the model ----

    const OPERATIONS = ["submit", "result", "conversations", "fork", "approvals", "decide", "status", "usage", "reports", "configure"] as const;

    pi.registerTool({
        name: "durable",
        label: "Durable agent",
        description:
            "Run an operation on the durable agent harness: a persistent, crash-safe agent whose conversations live in its own storage. Pick `operation`, put that operation's arguments in `args`. Operations: submit - hand a task to the durable agent, returns immediately, or with wait: true streams progress and waits for the settled answer (args: request_id, message, conversation_id?, wait?; by default the task runs on the root conversation, a conversation_id picks a separate thread); result - fetch a submitted task's outcome or answer (args: request_id); conversations - list the durable agent's persistent threads, newest first, ids usable as submit's conversation_id (no args); fork - copy a conversation into a new separate thread with its history and model, for example one thread per project (args: conversation_id?, at?); approvals - list parked tool calls waiting for a person (no args); decide - give or deny one of those (args: task_id, key, allow, note?); status - live runs and open submissions (no args); usage - token and cost totals (no args); reports - fault reports the server has seen this run, empty when all is well (args: clear?); configure - change a conversation's model when it is wrong or unavailable (args: model, \"provider/modelId\" or null, conversation_id? to re-model one thread instead of the root; consider telling the user before using this).",
        parameters: Type.Object({
            operation: Type.Union(OPERATIONS.map((operation) => Type.Literal(operation))),
            args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "The operation's arguments, as above." })),
        }),
        reachesTools: () => "all",
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            // executeTool returns an outcome wrapper; the nested result is what the model must see.
            // onUpdate flows to the sub-tool (durable_submit turns wait:true progress into partial results).
            const outcome = await ctx.executeTool(`durable_${params.operation}`, params.args ?? {}, { signal, onUpdate });
            return {
                content: outcome.result.content ?? [],
                details: undefined,
                isError: outcome.isError || outcome.result.isError === true,
            };
        },
    });

    pi.on("session_shutdown", async () => {
        await client.close(); // the spawned server closes its storage cleanly and exits
    });

    pi.registerCommand("durable", {
        description: "Show the durable bridge configuration",
        handler: async (_args, ctx) => {
            ctx.ui.notify(
                `server: ${existsSync(SERVER) ? SERVER : `${SERVER} (missing)`}\nstorage: ${STORAGE}\nmodel: ${MODEL ?? "(unset — set DURABLE_BRIDGE_MODEL; --faux in DURABLE_BRIDGE_ARGS for scripted answers)"}`,
                "info",
            );
        },
    });
}
