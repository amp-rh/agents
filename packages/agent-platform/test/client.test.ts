/**
 * Tests for the shared durable bridge client (`src/client.ts`) against a real
 * server process: request/response, token auth from the client side, error
 * propagation, progress updates during a wait:true submit, the close-then-
 * respawn handoff, and death diagnostics (a server that dies on spawn gets
 * its stderr tail into the rejection) — what the pi extension relies on,
 * tested once here instead of once per embedder.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDurableBridgeClient, type DurableBridgeUpdate } from "../src/index.ts";

const SERVER = new URL("../src/server.ts", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "durable-client-test-"));
const storage = join(dir, "bridge.sqlite");

const clients: Array<ReturnType<typeof createDurableBridgeClient>> = [];

function boot(storagePath: string, extraArgs = "", token?: string): ReturnType<typeof createDurableBridgeClient> {
    const client = createDurableBridgeClient({
        server: SERVER,
        storage: storagePath,
        args: `--faux ${extraArgs}`.trim(),
        token,
    });
    clients.push(client);
    return client;
}

/** Wait for the client's server to answer its first info (spawn + storage open). */
async function ready(client: ReturnType<typeof createDurableBridgeClient>, timeoutMs = 20_000): Promise<void> {
    const started = Date.now();
    for (;;) {
        try {
            const info = await client.request("info", {}, { timeoutMs: 2_000 });
            assert.equal((info as { server: string }).server, "durable-bridge");
            return;
        } catch (error) {
            if (Date.now() - started > timeoutMs) throw error;
            await delay(250);
        }
    }
}

after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    rmSync(dir, { recursive: true, force: true });
});

describe("durable bridge client", () => {
    const client = boot(storage, "--token test-client-secret", "test-client-secret");

    before(() => ready(client));

    it("round-trips requests on one shared server process", async () => {
        const status = await client.request("status", {}, { timeoutMs: 10_000 });
        assert.equal((status as { scheduling: string }).scheduling, "running");
    });

    it("rejects with the server's error message", async () => {
        await assert.rejects(
            client.request("result", { requestId: "never-submitted" }, { timeoutMs: 10_000 }),
            /unknown requestId/,
        );
    });

    it("includes the server's dying stderr in the rejection", async () => {
        // No --model, no --faux: the server refuses to start (exit 2) and
        // stderr is the only place the reason is written. The rejection must
        // carry that reason, not just the exit code.
        const doomed = createDurableBridgeClient({ server: SERVER, storage: join(dir, "unconfigured.sqlite") });
        clients.push(doomed);
        await assert.rejects(doomed.request("info", {}, { timeoutMs: 10_000 }), /no model configured/);
    });

    it("streams progress updates of a wait:true submit before its response", async () => {
        const updates: DurableBridgeUpdate[] = [];

        // The faux script parks on the approval gate, so the wait:true submit
        // stays open until this side decides; every entry the run commits
        // meanwhile (assistant message, tool activity) must arrive as updates.
        // The client only routes updates while a request is pending, so anything
        // collected here is by construction a progress notification that
        // preceded the settled result.
        const submitted = client.request(
            "submit",
            { requestId: "client-update-test:1", content: "say hi", wait: true },
            {
                timeoutMs: 120_000,
                onUpdate: (update) => updates.push(update),
            },
        );

        const key = await waitForApproval(client);
        await client.request("decide", { taskId: key.taskId, key: key.key, allow: true, note: "client test" }, { timeoutMs: 30_000 });
        const result = await submitted;

        assert.equal((result as { status: string }).status, "done");
        assert.ok((result as { answer: string }).answer.length > 0, "the settled answer is empty");
        assert.ok(updates.length > 0, "no progress updates streamed during the wait");
        const kinds = new Set(updates.map((update) => update.kind));
        assert.ok(kinds.has("pi.assistant"), `streamed kinds ${[...kinds].join(", ")} lack an assistant entry`);
        assert.ok(kinds.has("pi.tool-result"), `streamed kinds ${[...kinds].join(", ")} lack the tool result`);
    });

    it("a client without the token cannot reach a token-locked server", async () => {
        // The server requires the secret (via --token in spawn args); this client
        // never sends it, so every request is rejected before the op runs.
        const serverArgToken = "--token another-secret";
        const intruder = boot(join(dir, "locked.sqlite"), serverArgToken);
        await assert.rejects(ready(intruder, 8_000), /unauthorized/);
    });

    it("closes its server, and a new client can take over the storage", async () => {
        const one = boot(join(dir, "handoff.sqlite"));
        await ready(one);
        await one.close();

        const two = boot(join(dir, "handoff.sqlite"));
        await ready(two); // the storage was cleanly released (the server exits 0 on hangup)
        await two.request("result", { requestId: "never-submitted" }, { timeoutMs: 10_000 }).catch(() => {
            // expected unknown-requestId rejection; proves the new server serves
        });
    });
});

interface ApprovalKey {
    taskId: number;
    key: string;
}

/** Poll approval_requests until the parked faux bash call shows up. */
async function waitForApproval(client: ReturnType<typeof createDurableBridgeClient>, timeoutMs = 60_000): Promise<ApprovalKey> {
    const started = Date.now();
    for (;;) {
        const requests = await client.request("approval_requests", {}, { timeoutMs: 10_000 });
        const list = (requests as { requests: Array<{ taskId: number; key: string }> }).requests;
        if (list.length > 0) return { taskId: list[0].taskId, key: list[0].key };
        if (Date.now() - started > timeoutMs) throw new Error("no approval request appeared in time");
        await delay(200);
    }
}
