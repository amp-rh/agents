/**
 * The durable bridge client: talk to one durable server process over its
 * stdio NDJSON protocol. Shared by embedders (the pi extension imports this
 * module instead of speaking the protocol itself), so the protocol lives in
 * exactly two tested places: this client and `server.ts`'s ops table.
 *
 * The client adds no policy: it resolves nothing, approves nothing, and never
 * touches the storage — the server it spawns is the one writer. It owns the
 * child process for its lifetime; a second client pointed at the same storage
 * must wait for the first to close (one writer per storage, like the server
 * header explains).
 *
 * Protocol (see server.ts): requests {id, op, args, token?}; responses
 * {id, ok, result?|error}; updates {id, update} arrive before their request's
 * response while a wait:true submit runs and are handed to
 * `onUpdate` if the request passed one.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface DurableBridgeClientOptions {
    /** Absolute path of the server entry (`packages/agent-platform/src/server.ts`). */
    readonly server: string;
    /** SQLite file the server owns; its parent directory is created at spawn. */
    readonly storage: string;
    /** The model the server runs with, `provider/modelId`; omit when the storage pins one. */
    readonly model?: string;
    /**
     * Extra raw server arguments, space-split, exactly as on the command line:
     * "--faux", "--no-approvals", "--models-config /path/models.json", ...
     * Paths with spaces are not supported (quote-free, as the env var is).
     */
    readonly args?: string;
    /** The spawn secret the server requires; sent on every request. Required when the server runs with --token. */
    readonly token?: string;
}

/** One progress notification of a request still in flight (submit with wait: true). */
export interface DurableBridgeUpdate {
    /** Transcript entry kind pi-durable commits: "pi.user", "pi.assistant", "pi.tool-result", ... */
    readonly kind: string;
    /** The entry's text when it carries any (the answer as it grows, a tool result). */
    readonly text?: string;
    /** Raw payload of a tool_result entry. */
    readonly data?: unknown;
}

export interface DurableBridgeRequestOptions {
    /** Reject the request after this long; default 10_000. */
    readonly timeoutMs?: number;
    /** Progress notifications arrive here while the request is in flight. */
    readonly onUpdate?: (update: DurableBridgeUpdate) => void;
}

export interface DurableBridgeClient {
    /** One protocol request; resolves with the op's result, rejects with the server's error. */
    request(op: string, args?: object, options?: DurableBridgeRequestOptions): Promise<unknown>;
    /**
     * End the session: hang up stdin, let the server close its storage and
     * exit, kill after a grace period. Safe to call any time, and again.
     */
    close(): Promise<void>;
}

interface ProtocolLine {
    id: number;
    ok?: boolean;
    result?: unknown;
    error?: string;
    update?: DurableBridgeUpdate;
}

/** Spawn-and-share one durable server over stdio; import this, don't re-implement it. */
export function createDurableBridgeClient(options: DurableBridgeClientOptions): DurableBridgeClient {
    let child: ChildProcess | undefined;
    let buffer = "";
    let nextId = 0;
    const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void; onUpdate?: (update: DurableBridgeUpdate) => void }>();

    const spawnServer = (): ChildProcess => {
        if (!existsSync(options.server)) {
            throw new Error(
                `durable bridge server not found at ${options.server}; set DURABLE_BRIDGE_SERVER to packages/agent-platform/src/server.ts (absolute)`,
            );
        }
        mkdirSync(dirname(options.storage), { recursive: true });
        const argv = [options.server, "--storage", options.storage];
        if (options.token !== undefined) argv.push("--token", options.token);
        if (options.model !== undefined) argv.push("--model", options.model);
        if (options.args !== undefined) argv.push(...options.args.split(" ").filter((arg) => arg !== ""));
        const server = spawn(process.execPath, ["--experimental-strip-types", ...argv], {
            stdio: ["pipe", "pipe", "pipe"], // protocol on stdout, diagnostics captured below
        });
        // The server's stderr is where it explains itself ("no model configured:
        // ..."), but a pi caller cannot see this process's stderr — keep a capped
        // tail and attach it to the death error, so a server that refuses to
        // start reports the reason, not just the exit code.
        let stderrLog = "";
        server.stderr!.setEncoding("utf8");
        server.stderr!.on("data", (chunk: string) => {
            stderrLog += chunk;
            if (stderrLog.length > 8192) stderrLog = stderrLog.slice(-4096); // keep the newest
        });
        server.stdin!.on("error", () => {
            // Writing to a server that already died: the exit handler rejects the
            // in-flight requests with the real reason; this is just EPIPE's echo.
        });
        server.stdout!.setEncoding("utf8");
        server.stdout!.on("data", (chunk: string) => {
            buffer += chunk;
            let index: number;
            while ((index = buffer.indexOf("\n")) >= 0) {
                const text = buffer.slice(0, index);
                buffer = buffer.slice(index + 1);
                if (text.trim() === "") continue;
                let message: ProtocolLine;
                try {
                    message = JSON.parse(text) as ProtocolLine;
                } catch {
                    continue; // not a protocol line; the server keeps diagnostics on stderr anyway
                }
                const entry = pending.get(message.id);
                if (entry === undefined) continue; // an update trailing its resolved request
                if (message.update !== undefined) {
                    entry.onUpdate?.(message.update); // progress notifications precede the response
                    continue;
                }
                pending.delete(message.id);
                if (message.ok === true) entry.resolve(message.result);
                else entry.reject(new Error(message.error ?? "unknown server error"));
            }
        });
        const died = (error: Error) => {
            for (const entry of pending.values()) entry.reject(error);
            pending.clear();
        };
        server.on("exit", (code, signal) => {
            const tail = stderrLog
                .split("\n")
                .filter((line) => line.trim() !== "")
                .slice(-3)
                .join(" | ");
            const signalNote = signal === null ? "" : `, signal ${signal}`;
            died(new Error(`durable server exited (code ${code}${signalNote})${tail === "" ? "" : `: ${tail}`}`));
        });
        server.on("error", died);
        child = server;
        return server;
    };

    return {
        request(op, args = {}, requestOptions = {}) {
            const current = child;
            const server = current !== undefined && current.exitCode === null && !current.killed ? current : spawnServer();
            const id = ++nextId;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`${op} timed out after ${requestOptions.timeoutMs ?? 10_000}ms`));
                }, requestOptions.timeoutMs ?? 10_000);
                pending.set(id, {
                    resolve: (result) => {
                        clearTimeout(timer);
                        resolve(result);
                    },
                    reject: (error) => {
                        clearTimeout(timer);
                        reject(error);
                    },
                    onUpdate: requestOptions.onUpdate,
                });
                const request = options.token === undefined ? { id, op, args } : { id, op, args, token: options.token };
                server.stdin!.write(`${JSON.stringify(request)}\n`);
            });
        },

        async close() {
            const server = child;
            if (server === undefined || server.exitCode !== null) return;
            child = undefined;
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    if (server.exitCode === null) server.kill();
                    resolve();
                }, 5_000);
                server.on("exit", () => {
                    clearTimeout(timer);
                    resolve();
                });
                server.stdin!.end(); // the server's own "client hung up" path
            });
        },
    };
}
