/**
 * The durable bridge for pi: one visible `durable` router tool over
 * codemode-exposed sub-tools, each spawning-and-sharing one durable server
 * process that owns the storage (one writer per storage; pi never opens the
 * SQLite file). Install globally by copying or symlinking this file into
 * `~/.pi/agent/extensions/`; hot-reload it there with `/reload`.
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
 * The protocol is the ops table in the server; add a sub-tool here when you
 * add an op there. Sub-tools are `exposure: "codemode"`: never declared to
 * the model, called by the router via ctx.executeTool(), which validates
 * each sub-tool's arguments as if the model had issued them.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Type } from "typebox";

const SERVER = process.env.DURABLE_BRIDGE_SERVER ?? resolve(import.meta.dirname, "../../packages/agent-platform/src/server.ts");
const STORAGE = process.env.DURABLE_BRIDGE_STORAGE ?? join(homedir(), ".pi/agent/data/durable-bridge.sqlite");
const MODEL = process.env.DURABLE_BRIDGE_MODEL;
// One secret per pi process: each server this extension spawns is told it,
// and only requests carrying it are honored (server-side: --token).
const TOKEN = randomBytes(24).toString("hex");

interface Response {
    id: number;
    ok: boolean;
    result?: unknown;
    error?: string;
}

/** Minimal NDJSON client for the durable server's stdio protocol. */
class DurableClient {
    #child: ChildProcess | undefined;
    #pending = new Map<number, { resolve: (response: Response) => void; reject: (error: Error) => void }>();
    #buffer = "";
    #nextId = 0;

    #spawn(): ChildProcess {
        if (!existsSync(SERVER)) {
            throw new Error(
                `durable bridge server not found at ${SERVER}; set DURABLE_BRIDGE_SERVER to packages/agent-platform/src/server.ts (absolute)`,
            );
        }
        mkdirSync(dirname(STORAGE), { recursive: true });
        const args = [SERVER, "--storage", STORAGE, "--token", TOKEN];
        if (MODEL) args.push("--model", MODEL);
        if (process.env.DURABLE_BRIDGE_ARGS) args.push(...process.env.DURABLE_BRIDGE_ARGS.split(" ").filter((arg) => arg !== ""));
        const child = spawn(process.execPath, ["--experimental-strip-types", ...args], { stdio: ["pipe", "pipe", "inherit"] });
        child.stdout!.setEncoding("utf8");
        child.stdout!.on("data", (chunk: string) => {
            this.#buffer += chunk;
            let index: number;
            while ((index = this.#buffer.indexOf("\n")) >= 0) {
                const response = JSON.parse(this.#buffer.slice(0, index)) as Response;
                this.#buffer = this.#buffer.slice(index + 1);
                const entry = this.#pending.get(response.id);
                if (entry !== undefined) {
                    this.#pending.delete(response.id);
                    entry.resolve(response);
                }
            }
        });
        const died = (error: Error) => {
            for (const pending of this.#pending.values()) pending.reject(error);
            this.#pending.clear();
        };
        child.on("exit", (code) => died(new Error(`durable server exited (code ${code})`)));
        child.on("error", died);
        this.#child = child;
        return child;
    }

    request(op: string, args: object, timeoutMs: number): Promise<unknown> {
        const alive = this.#child !== undefined && this.#child.exitCode === null && !this.#child.killed;
        const child = alive ? this.#child : this.#spawn();
        const id = ++this.#nextId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new Error(`${op} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.#pending.set(id, {
                resolve: (response) => {
                    clearTimeout(timer);
                    if (response.ok) resolve(response.result);
                    else reject(new Error(response.error ?? "unknown server error"));
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            child.stdin!.write(`${JSON.stringify({ id, op, args, token: TOKEN })}\n`);
        });
    }

    /**
     * End the session with the server: hang up stdin, let it close its
     * harness and exit 0 (as covered by the server test), kill after a grace
     * period. Called from `session_shutdown`; safe to call any time.
     */
    async close(): Promise<void> {
        const child = this.#child;
        if (child === undefined || child.exitCode !== null) return;
        this.#child = undefined;
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                if (child.exitCode === null) child.kill();
                resolve();
            }, 5_000);
            child.on("exit", () => {
                clearTimeout(timer);
                resolve();
            });
            child.stdin!.end(); // the server's own "client hung up" path
        });
    }
}

const client = new DurableClient();
const SHORT = 30_000;
const RUN = 600_000; // a submit waits for its whole run, parked approvals included

function pretty(value: unknown): string {
    return JSON.stringify(value, null, 2);
}

export default function (pi: ExtensionAPI) {
    // ---- Sub-tools: exposure "codemode" (callable, never declared to the model) ----

    pi.registerTool({
        name: "durable_submit",
        description:
            "Hand a task to the durable agent. Returns immediately with the submission's state (wait: true instead waits for the whole run). Check the outcome with durable_result; if the run parks for approval, unblock it with durable_decide.",
        parameters: Type.Object({
            request_id: Type.String({
                description: "Stable idempotency key. One id per logically distinct task; resending the same id never duplicates the run.",
            }),
            message: Type.String({ description: "What the durable agent should do.", minLength: 1 }),
            wait: Type.Optional(Type.Boolean({ description: "Wait for the run to settle instead of returning at once. Default false." })),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const result = await client.request(
                "submit",
                { requestId: params.request_id, content: params.message, wait: params.wait ?? false },
                params.wait === true ? RUN : SHORT,
            );
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    pi.registerTool({
        name: "durable_result",
        description: "Fetch the outcome of a task submitted to the durable agent: its state while the run is open, its answer once settled.",
        parameters: Type.Object({
            request_id: Type.String({ description: "The request_id the task was submitted with." }),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const result = await client.request("result", { requestId: params.request_id }, SHORT);
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    pi.registerTool({
        name: "durable_approvals",
        description: "List tool calls of the durable agent that are parked, waiting for a person's decision. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("approval_requests", {}, SHORT);
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    pi.registerTool({
        name: "durable_decide",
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
            const result = await client.request("decide", args, SHORT);
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    pi.registerTool({
        name: "durable_status",
        description: "The durable agent's live runs, parked work, and open submissions. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("status", {}, SHORT);
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    pi.registerTool({
        name: "durable_usage",
        description: "Token and cost totals of the durable agent's sessions. No arguments.",
        parameters: Type.Object({}),
        exposure: "codemode",
        async execute() {
            const result = await client.request("usage", {}, SHORT);
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    pi.registerTool({
        name: "durable_configure",
        description:
            "Reconfigure the durable agent's model: use this when the configured model is wrong or unavailable (runs answer no_model). model: \"provider/modelId\" to set, or null to clear.",
        parameters: Type.Object({
            model: Type.Union([Type.String(), Type.Null()], {
                description: 'The new model, e.g. "openai/gpt-5.2"; or null to clear.',
            }),
        }),
        exposure: "codemode",
        async execute(_toolCallId, params) {
            const result = await client.request("configure", { model: params.model }, SHORT);
            return { content: [{ type: "text", text: pretty(result) }] };
        },
    });

    // ---- The router: the only tool declared to the model ----

    const OPERATIONS = ["submit", "result", "approvals", "decide", "status", "usage", "configure"] as const;

    pi.registerTool({
        name: "durable",
        description:
            "Run an operation on the durable agent harness: a persistent, crash-safe agent whose conversations live in its own storage. Pick `operation`, put that operation's arguments in `args`. Operations: submit - hand a task to the durable agent, returns immediately (args: request_id, message, wait?); result - fetch a submitted task's outcome or answer (args: request_id); approvals - list parked tool calls waiting for a person (no args); decide - give or deny one of those (args: task_id, key, allow, note?); status - live runs and open submissions (no args); usage - token and cost totals (no args); configure - change the durable agent's model when it is wrong or unavailable (args: model, \"provider/modelId\" or null; consider telling the user before using this).",
        parameters: Type.Object({
            operation: Type.Union(OPERATIONS.map((operation) => Type.Literal(operation))),
            args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "The operation's arguments, as above." })),
        }),
        reachesTools: () => "all",
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            // executeTool returns an outcome wrapper; the nested result is what the model must see.
            const outcome = await ctx.executeTool(`durable_${params.operation}`, params.args ?? {}, { signal });
            return {
                content: outcome.result.content ?? [],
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
                `server: ${existsSync(SERVER) ? SERVER : `${SERVER} (missing)`}\nstorage: ${STORAGE}${MODEL ? `\nmodel: ${MODEL}` : ""}`,
                "info",
            );
        },
    });
}

// Structural type for pi's ExtensionAPI; pi provides the real one at runtime.
interface ExtensionAPI {
    registerTool(tool: Record<string, unknown>): unknown;
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void): unknown;
    registerCommand(name: string, command: { description: string; handler: (args: string, ctx: { ui: { notify: (message: string, kind: string) => void } }) => Promise<void> }): unknown;
}

