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

function startServer(
    storagePath: string,
    extraArgs: string[] = [],
): { child: ChildProcess; request: (op: string, args?: object, timeoutMs?: number, token?: string) => Promise<Response> } {
    const child = spawn(
        process.execPath,
        ["--experimental-strip-types", serverScript, "--storage", storagePath, "--faux", ...extraArgs],
        { stdio: ["pipe", "pipe", "inherit"] }, // server logs (if any) go to our stderr, protocol to stdout
    );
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
    const request = (op: string, args: object = {}, timeoutMs = 10_000, token?: string) =>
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
            const request = token === undefined ? { id, op, args } : { id, op, args, token };
            child.stdin!.write(`${JSON.stringify(request)}\n`);
        });
    return { child, request };
}

let server: ReturnType<typeof startServer>;

/** Every spawned server; hung up in after() and expected to exit 0. */
const servers: ReturnType<typeof startServer>[] = [];

function boot(storagePath: string, extraArgs: string[] = []): ReturnType<typeof startServer> {
    const instance = startServer(storagePath, extraArgs);
    servers.push(instance);
    return instance;
}

before(async () => {
    server = boot(storage);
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
    // harness and exits 0 without being killed. Every booted server is hung
    // up together; all must exit cleanly.
    for (const instance of servers) instance.child.stdin!.end();
    await Promise.all(
        servers.map(async (instance) => {
            const exited = new Promise<number>((resolve) => {
                if (instance.child.exitCode !== null) resolve(instance.child.exitCode);
                else instance.child.on("exit", (code) => resolve(code ?? -1));
            });
            const code = await Promise.race([
                exited,
                delay(10_000).then(() => {
                    instance.child.kill();
                    return -1;
                }),
            ]);
            assert.equal(code, 0, "the server must exit cleanly when its client hangs up");
        }),
    );
    rmSync(dir, { recursive: true, force: true });
});

describe("durable server protocol", () => {
    it("lists its ops", async () => {
        const info = await server.request("info");
        assert.ok(info.ok);
        const result = info.result as { ops: string[] };
        for (const op of ["info", "submit", "result", "approval_requests", "decide", "status", "usage", "configure"]) {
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

    it("reports whether auth is required", async () => {
        const info = await server.request("info");
        assert.equal((info.result as { auth: boolean }).auth, false); // no --token on this server
    });
});

describe("durable server token auth", () => {
    const secret = `test-secret-${Math.random().toString(36).slice(2)}`;
    let authed: ReturnType<typeof startServer>;

    before(async () => {
        authed = boot(join(dir, "authed.sqlite"), ["--token", secret]);
        for (let attempt = 0; ; attempt++) {
            try {
                await authed.request("info", {}, 5_000, secret);
                return;
            } catch (error) {
                if (attempt >= 40) throw error;
                await delay(500);
            }
        }
    });

    it("rejects requests without a token or with a wrong one, before the op runs", async () => {
        const missing = await authed.request("info", {}, 5_000);
        assert.equal(missing.ok, false);
        assert.match(missing.error!, /unauthorized/);
        const wrong = await authed.request("info", {}, 5_000, `not-${secret}`);
        assert.equal(wrong.ok, false);
        assert.match(wrong.error!, /unauthorized/);
        // Rejected on every op, including the one that would deliver approval decisions.
        const decide = await authed.request("decide", { taskId: 1, key: "k", allow: true }, 5_000);
        assert.match(decide.error!, /unauthorized/);
    });

    it("serves the right token", async () => {
        const info = await authed.request("info", {}, 5_000, secret);
        assert.ok(info.ok);
        assert.equal((info.result as { auth: boolean }).auth, true);
    });
});

describe("durable server configure op", () => {
    let own: ReturnType<typeof startServer>;

    before(async () => {
        own = boot(join(dir, "configure.sqlite"));
        for (let attempt = 0; ; attempt++) {
            try {
                const info = await own.request("info", {}, 5_000);
                assert.ok(info.ok);
                return;
            } catch (error) {
                if (attempt >= 40) throw error;
                await delay(500);
            }
        }
    });

    it("applies and echoes a model string", async () => {
        const set = await own.request("configure", { model: "faux/faux-1" });
        assert.ok(set.ok, `configure failed: ${set.error}`);
        assert.equal((set.result as { model: string }).model, "faux/faux-1");
    });

    it("validates the model argument", async () => {
        for (const bad of [{}, { model: "no-slash" }, { model: "" }, { model: 7 }]) {
            const response = await own.request("configure", bad);
            assert.equal(response.ok, false, `configure accepted ${JSON.stringify(bad)}`);
        }
    });

    it("clearing the model makes runs fail no_model, and setting one restores them", async () => {
        const cleared = await own.request("configure", { model: null });
        assert.ok(cleared.ok);
        assert.equal((cleared.result as { model: string | null }).model, null);

        const submitted = await own.request("submit", { requestId: "configure-test:1", content: "say hi", wait: false });
        assert.ok(submitted.ok);
        let settled: { status: string; reason?: string } | undefined;
        for (let attempt = 0; attempt < 100 && settled === undefined; attempt++) {
            const response = await own.request("result", { requestId: "configure-test:1" });
            const result = response.result as { status: string; reason?: string };
            if (result.status === "unanswered") settled = result;
            else await delay(100);
        }
        assert.ok(settled !== undefined, "the run without a model never settled");
        assert.equal(settled!.reason, "no_model");

        const restored = await own.request("configure", { model: "faux/faux-1" });
        assert.ok(restored.ok);
        assert.equal((restored.result as { model: string }).model, "faux/faux-1");
    });
});
