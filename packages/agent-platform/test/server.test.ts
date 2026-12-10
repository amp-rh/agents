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
        for (const op of ["info", "submit", "result", "conversations", "fork", "approval_requests", "decide", "status", "usage", "reports", "configure"]) {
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

describe("durable server multi-conversation ops", () => {
    interface Listed {
        id: number;
        root?: boolean;
        parent?: { conversationId: number; at: number };
    }

    it("rejects unknown and malformed conversation ids", async () => {
        const unknownSubmit = await server.request("submit", { requestId: "mult:test-unknown", content: "hi", conversationId: 999_999 });
        assert.equal(unknownSubmit.ok, false);
        assert.match(unknownSubmit.error!, /unknown conversationId 999999/);

        const unknownFork = await server.request("fork", { conversationId: 999_999 });
        assert.equal(unknownFork.ok, false);
        assert.match(unknownFork.error!, /unknown conversationId 999999/);

        for (const bad of ["x", 0, -1, 3.5, null]) {
            const response = await server.request("fork", { conversationId: bad });
            assert.equal(response.ok, false, `fork accepted conversationId ${JSON.stringify(bad)}`);
        }
        const badAt = await server.request("fork", { at: "x" });
        assert.equal(badAt.ok, false);
        assert.match(badAt.error!, /"at" must be a positive integer id/);
    });

    it("lists conversations, root flagged, newest first", async () => {
        const response = await server.request("conversations");
        assert.ok(response.ok, response.error);
        const { conversations, cursor } = response.result as { conversations: Listed[]; cursor: unknown };
        assert.ok(Array.isArray(conversations));
        const root = conversations.find((record) => record.root === true);
        assert.ok(root !== undefined, "the reserved root conversation is not flagged");
        assert.equal(cursor, null); // the few conversations so far fit one page
    });

    it("forks the root and runs a task on the fork", async () => {
        const listed = (await server.request("conversations")).result as { conversations: Listed[] };
        const rootId = (listed.conversations.find((record) => record.root === true))!.id;

        const forked = await server.request("fork", {}); // defaults: the root, through its newest entry
        assert.ok(forked.ok, forked.error);
        const forkA = forked.result as { conversationId: number; forkedFrom: number; at: number };
        assert.notEqual(forkA.conversationId, rootId);
        assert.equal(forkA.forkedFrom, rootId);
        assert.ok(Number.isInteger(forkA.at));

        // The fork is listed with its parent ancestry.
        const afterFork = (await server.request("conversations")).result as { conversations: Listed[] };
        const record = afterFork.conversations.find((entry) => entry.id === forkA.conversationId);
        assert.ok(record !== undefined, "the fork is not listed");
        assert.equal(record.parent!.conversationId, rootId);

        // A task on the fork settles with its own answer, on that conversation.
        const submitted = await server.request("submit", { requestId: "mult:thread-a", content: "hi", conversationId: forkA.conversationId, wait: false });
        assert.ok(submitted.ok, submitted.error);
        assert.equal((submitted.result as { conversationId: number }).conversationId, forkA.conversationId);
        await pollResult("mult:thread-a", "Answered in the first forked thread.");
    });

    it("keeps threads separate and the root working", async () => {
        const forked = await server.request("fork", {});
        assert.ok(forked.ok, forked.error);
        const forkB = forked.result as { conversationId: number };

        // Two threads in flight: the root keeps answering while a fork runs its own task.
        await server.request("submit", { requestId: "mult:thread-b", content: "hi", conversationId: forkB.conversationId, wait: false });
        await server.request("submit", { requestId: "mult:root", content: "hi", wait: false });
        await pollResult("mult:thread-b", undefined);
        await pollResult("mult:root", undefined);
        const answerA = JSON.stringify(((await server.request("result", { requestId: "mult:thread-a" })).result as { answer: string }).answer);
        assert.notEqual(answerA, "undefined", "the earlier fork's answer disappeared");
    });

    it("re-models one thread without disturbing the root", async () => {
        const forked = await server.request("fork", {});
        assert.ok(forked.ok, forked.error);
        const forkC = forked.result as { conversationId: number };

        // An unknown thread is rejected like everywhere else.
        const unknown = await server.request("configure", { model: "faux/faux-1", conversationId: 999_999 });
        assert.equal(unknown.ok, false);
        assert.match(unknown.error!, /unknown conversationId 999999/);

        // Clearing the fork's model strands only the fork.
        const cleared = await server.request("configure", { model: null, conversationId: forkC.conversationId });
        assert.ok(cleared.ok, cleared.error);
        assert.equal((cleared.result as { conversationId: number }).conversationId, forkC.conversationId);
        assert.equal((cleared.result as { model: string | null }).model, null);

        await server.request("submit", { requestId: "mult:remodel-strand", content: "hi", conversationId: forkC.conversationId, wait: false });
        let stranded: { status: string; reason?: string } | undefined;
        for (let attempt = 0; attempt < 100 && stranded === undefined; attempt++) {
            const result = (await server.request("result", { requestId: "mult:remodel-strand" })).result as { status: string; reason?: string };
            if (result.status === "unanswered") stranded = result;
            else await delay(100);
        }
        assert.ok(stranded !== undefined, "the modelless fork never settled");
        assert.equal(stranded!.reason, "no_model");

        // ...while the root, never re-modeled, keeps answering.
        await server.request("submit", { requestId: "mult:remodel-root", content: "hi", wait: false });
        await pollResult("mult:remodel-root", "Answered on the untouched root thread.");

        // Restoring the fork's model brings the thread back to work.
        const restored = await server.request("configure", { model: "faux/faux-1", conversationId: forkC.conversationId });
        assert.ok(restored.ok, restored.error);
        await server.request("submit", { requestId: "mult:remodel-back", content: "hi", conversationId: forkC.conversationId, wait: false });
        await pollResult("mult:remodel-back", "Answered after re-modeling the fork.");
    });

    it("paginates the conversation list through cursors", async () => {
        const seen: number[] = [];
        let cursor: object | null = null;
        for (let page = 0; page < 10; page++) {
            const response = await server.request("conversations", { limit: 1, ...(cursor === null ? {} : { cursor }) });
            assert.ok(response.ok, response.error);
            const result = response.result as { conversations: Listed[]; cursor: object | null };
            seen.push(...result.conversations.map((record) => record.id));
            cursor = result.cursor;
            if (cursor === null) break;
        }
        assert.ok(new Set(seen).size === seen.length, "a conversation appears twice across pages");
        assert.ok(seen.length >= 3, `expected at least three conversations, saw ${seen.length}`);
    });
});

/** Poll a submission's result until settled; expects `answer` when given. */
async function pollResult(requestId: string, answer: string | undefined): Promise<void> {
    for (let attempt = 0; attempt < 150; attempt++) {
        const response = await server.request("result", { requestId });
        if (response.ok) {
            const result = response.result as { status: string; answer?: string };
            if (result.status === "done") {
                if (answer !== undefined) assert.equal(result.answer, answer);
                return;
            }
            if (result.status === "unanswered") throw new Error(`request ${requestId} settled unanswered`);
        }
        await delay(100);
    }
    throw new Error(`request ${requestId} never settled`);
}

describe("durable server commit idempotency", () => {
    // The answer a settled run produces is committed to the conversation once,
    // no matter how often `result` (or `wait`) observes the settled record:
    // the entry carries the settled record's stable id, so re-committing is
    // an in-place update. Guarded here because a regression would silently
    // pollute every conversation with duplicate answers.
    let own: ReturnType<typeof boot>;
    const ownStorage = join(dir, "result-idem.sqlite");

    before(async () => {
        own = boot(ownStorage);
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

    it("polling result after settle never appends duplicate answers", async () => {
        const submitted = await own.request("submit", { requestId: "idem:1", content: "say the wrap-up line", wait: false });
        assert.ok(submitted.ok, submitted.error);
        // The faux script first asks for bash: it parks on the approval gate.
        await pollOwn("idem:1", "parked");
        const parked = (await own.request("approval_requests")).result as { requests: { taskId: number; key: string }[] };
        assert.ok(parked.requests.length === 1, "expected one parked bash call");
        const decided = await own.request("decide", { taskId: parked.requests[0].taskId, key: parked.requests[0].key, allow: true });
        assert.ok(decided.ok, decided.error);
        await pollOwn("idem:1", "done");

        // Two extra observations of the settled record...
        for (let i = 0; i < 2; i++) {
            const again = await own.request("result", { requestId: "idem:1" });
            assert.equal((again.result as { status: string }).status, "done");
        }

        // ...and the conversation still carries exactly one final answer entry.
        // (A read-only connection is a viewer: safe alongside the live server.)
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(ownStorage, { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name));
        const entriesTable = tables.find((name) => name.endsWith("entries"))!;
        const rows = db.prepare(`SELECT record FROM ${entriesTable} WHERE record LIKE '%pi.assistant%'`).all() as { record: string }[];
        const answers = rows.filter((row) => row.record.includes("finished the bash call"));
        assert.equal(answers.length, 1, `expected exactly one answer entry, saw ${answers.length}`);
        db.close();
    });

    async function pollOwn(requestId: string, until: "parked" | "done"): Promise<void> {
        for (let attempt = 0; attempt < 150; attempt++) {
            const parked = (await own.request("approval_requests")).result as { requests: unknown[] };
            const settled = (await own.request("result", { requestId })).result as { status?: string };
            if (until === "parked" && parked.requests.length > 0) return;
            if (until === "done" && settled.status === "done") return;
            await delay(100);
        }
        throw new Error(`request ${requestId} never reached ${until}`);
    }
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
