import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const serverScript = new URL("../src/server.ts", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "durable-server-test-"));
const storage = join(dir, "bridge.sqlite");

interface Response {
    id: number;
    ok: boolean;
    result?: unknown;
    error?: string;
}

function startServer(): { child: ChildProcess; request: (op: string, args?: object, timeoutMs?: number) => Promise<Response> } {
    const child = spawn(process.execPath, ["--experimental-strip-types", serverScript, "--storage", storage, "--faux"], {
        stdio: ["pipe", "pipe", "inherit"], // server logs (if any) go to our stderr, protocol to stdout
    });
    const pending = new Map<number, { resolve: (response: Response) => void; reject: (error: Error) => void }>();
    let buffer = "";
    let nextId = 0;
    let dead: Error | undefined;
    child.on("exit", (code) => {
        dead = new Error(`server exited (code ${code})`);
        for (const entry of pending.values()) entry.reject(dead);
        pending.clear();
    });
    child.on("error", (error) => {
        dead = error;
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
    });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
            const response = JSON.parse(buffer.slice(0, index)) as Response;
            buffer = buffer.slice(index + 1);
            const entry = pending.get(response.id);
            if (entry !== undefined) {
                pending.delete(response.id);
                entry.resolve(response);
            }
        }
    });
    const request = (op: string, args: object = {}, timeoutMs = 10_000) =>
        new Promise<Response>((resolve, reject) => {
            if (dead !== undefined) {
                reject(dead);
                return;
            }
            const id = ++nextId;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`${op} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            pending.set(id, {
                resolve: (response) => {
                    clearTimeout(timer);
                    resolve(response);
                },
                reject,
            });
            child.stdin!.write(`${JSON.stringify({ id, op, args })}\n`);
        });
    return { child, request };
}

let server: ReturnType<typeof startServer>;

before(async () => {
    server = startServer();
    // Wait for readiness: the info op answers once the storage is open.
    for (let attempt = 0; ; attempt++) {
        try {
            const info = await server.request("info", {}, 5_000);
            assert.ok(info.ok);
            return;
        } catch (error) {
            if (attempt >= 40) throw error; // ~20 s of startup allowance
            await delay(500);
        }
    }
});

after(async () => {
    server.child.kill();
    await new Promise<void>((resolve) => {
        if (server.child.exitCode !== null) resolve();
        else server.child.on("exit", () => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
});

describe("durable server protocol", () => {
    it("lists its ops", async () => {
        const info = await server.request("info");
        assert.ok(info.ok);
        const result = info.result as { ops: string[] };
        for (const op of ["info", "submit", "approval_requests", "decide", "status", "usage"]) {
            assert.ok(result.ops.includes(op), `op table missing ${op}`);
        }
    });

    it("rejects unknown ops and malformed arguments", async () => {
        const unknown = await server.request("nope");
        assert.equal(unknown.ok, false);
        assert.match(unknown.error!, /unknown op "nope"/);
        const badArgs = await server.request("submit", { requestId: "" });
        assert.equal(badArgs.ok, false);
        assert.match(badArgs.error!, /"requestId"/);
    });

    it("runs a submit through the approval gate to its answer", async () => {
        // The faux model asks for bash; the gate parks the call until a decision.
        // The submit settles only once the decision is delivered, so both run concurrently.
        const submitPromise = server.request("submit", { requestId: "server-test:1", content: "run date" }, 60_000);
        const decidePromise = (async () => {
            for (let attempt = 0; attempt < 100; attempt++) {
                const response = await server.request("approval_requests");
                const requests = (response.result as { requests: { taskId: number; key: string }[] }).requests;
                if (requests.length > 0) {
                    assert.equal(requests.length, 1);
                    const request = requests[0];
                    return server.request("decide", { taskId: request.taskId, key: request.key, allow: true });
                }
                await delay(100);
            }
            assert.fail("no approval request appeared");
        })();

        const [submit, decided] = await Promise.all([submitPromise, decidePromise]);
        assert.ok(submit.ok, `submit failed: ${submit.error}`);
        assert.equal((submit.result as { status: string }).status, "done");
        assert.equal((submit.result as { answer: string }).answer, "The durable agent finished the bash call.");

        assert.ok(decided.ok);
        const signal = (decided.result as { result: string }).result;
        assert.ok(signal === "delivered" || signal === "duplicate");
    });

    it("is idempotent for a settled requestId", async () => {
        const first = await server.request("submit", { requestId: "server-test:1", content: "run date" });
        const second = await server.request("submit", { requestId: "server-test:1", content: "run date" });
        assert.ok(first.ok && second.ok);
        assert.equal(
            (first.result as { submissionId: number }).submissionId,
            (second.result as { submissionId: number }).submissionId,
            "the same requestId must find the same submission, never a second run",
        );
        assert.equal((second.result as { status: string }).status, "done");
    });

    it("reports status and usage", async () => {
        const status = await server.request("status");
        assert.ok(status.ok);
        const result = status.result as { scheduling: string; tasks: unknown[]; submissions: unknown[] };
        assert.equal(result.scheduling, "running");
        assert.ok(Array.isArray(result.tasks));
        const usage = await server.request("usage");
        assert.ok(usage.ok);
    });
});
