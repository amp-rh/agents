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
    // Closing stdin is how a client ends a session: the server closes its
    // harness and exits 0 without being killed.
    server.child.stdin!.end();
    const exited = new Promise<number>((resolve) => {
        if (server.child.exitCode !== null) resolve(server.child.exitCode);
        else server.child.on("exit", (code) => resolve(code ?? -1));
    });
    const code = await Promise.race([exited, delay(10_000).then(() => {
        server.child.kill();
        return -1;
    })]);
    assert.equal(code, 0, "the server must exit cleanly when its client hangs up");
    rmSync(dir, { recursive: true, force: true });
});

describe("durable server protocol", () => {
    it("lists its ops", async () => {
        const info = await server.request("info");
        assert.ok(info.ok);
        const result = info.result as { ops: string[] };
        for (const op of ["info", "submit", "result", "approval_requests", "decide", "status", "usage"]) {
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

    it("answers a parked, decided run through the async result op", async () => {
        // Async submit: returns at once, the run parks on the approval gate.
        const submitted = await server.request("submit", { requestId: "server-test:1", content: "run date", wait: false });
        assert.ok(submitted.ok, `submit failed: ${submitted.error}`);
        assert.notEqual((submitted.result as { status: string }).status, "done");

        // Poll for the parked call, decide, then poll result until settled.
        let decided = false;
        let outcome: { status: string; answer?: string } | undefined;
        for (let attempt = 0; attempt < 100 && outcome === undefined; attempt++) {
            if (!decided) {
                const response = await server.request("approval_requests");
                const requests = (response.result as { requests: { taskId: number; key: string }[] }).requests;
                if (requests.length > 0) {
                    const decision = await server.request("decide", { taskId: requests[0].taskId, key: requests[0].key, allow: true });
                    const signal = (decision.result as { result: string } | undefined)?.result;
                    assert.ok(decision.ok && (signal === "delivered" || signal === "duplicate"));
                    decided = true;
                }
            }
            const response = await server.request("result", { requestId: "server-test:1" });
            const result = response.result as { status: string; answer?: string };
            if (result.status === "done") outcome = result;
            else await delay(100);
        }
        assert.ok(outcome !== undefined, "the decided run never settled");
        assert.equal(outcome.answer, "The durable agent finished the bash call.");
    });

    it("is idempotent for a settled requestId", async () => {
        const first = await server.request("result", { requestId: "server-test:1" });
        assert.ok(first.ok);
        assert.equal((first.result as { status: string }).status, "done");
        const resubmitted = await server.request("submit", { requestId: "server-test:1", content: "run date" });
        assert.ok(resubmitted.ok);
        assert.equal((resubmitted.result as { status: string }).status, "done");
        // The same submission: the idempotent resubmit found the settled one, started no run.
        const again = await server.request("result", { requestId: "server-test:1" });
        assert.equal((again.result as { answer: string }).answer, "The durable agent finished the bash call.");
    });

    it("rejects unknown requestIds for result and settles a plain answer", async () => {
        const unknown = await server.request("result", { requestId: "never-submitted" });
        assert.match(unknown.error!, /unknown requestId/);

        const submitted = await server.request("submit", { requestId: "server-test:2", content: "say hi", wait: false });
        assert.ok(submitted.ok);
        let outcome: { status: string; answer?: string } | undefined;
        for (let attempt = 0; attempt < 100 && outcome === undefined; attempt++) {
            const response = await server.request("result", { requestId: "server-test:2" });
            const result = response.result as { status: string; answer?: string };
            if (result.status === "done") outcome = result;
            else await delay(100);
        }
        assert.ok(outcome !== undefined, "the plain run never settled");
        assert.equal(outcome.answer, "A directly answered question.");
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
