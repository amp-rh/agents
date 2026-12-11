/**
 * Tests for the pi bridge extension's unconfigured posture
 * (`apps/pi-durable-bridge/extension.ts`): with no DURABLE_BRIDGE_MODEL and
 * no --faux, the server refuses to start (exit 2) and its stderr never
 * reaches the caller through pi — so the extension must reject every
 * operation up front with the fix in the message, and the /durable command
 * must show the unset model instead of hiding the line.
 *
 * The extension module reads its configuration at import time, so the
 * environment is pinned (temp storage, no model, no --faux) before the
 * dynamic import and nothing here touches the machine's real durable
 * storage: the unconfigured client never spawns a server at all.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "bridge-extension-test-"));
process.env.DURABLE_BRIDGE_STORAGE = join(dir, "bridge.sqlite");
delete process.env.DURABLE_BRIDGE_MODEL;
delete process.env.DURABLE_BRIDGE_ARGS;

const extension = await import("../apps/pi-durable-bridge/extension.ts");

/** Minimal ExtensionAPI capture: the test only needs the registrations. */
const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
const commands = new Map<string, { handler: (args: string, ctx: never) => Promise<void> }>();
extension.default({
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
        tools.set(tool.name, tool);
    },
    registerCommand: (name: string, definition: { handler: (args: string, ctx: never) => Promise<void> }) => {
        commands.set(name, definition);
    },
    on: () => {},
} as never);

after(async () => {
    rmSync(dir, { recursive: true, force: true });
});

describe("pi durable bridge, unconfigured", () => {
    it("rejects operations with the fix instead of a bare exit code", async () => {
        const status = tools.get("durable_status");
        assert.ok(status !== undefined, "durable_status is not registered");
        await assert.rejects(status.execute("test", {}, undefined, undefined), /DURABLE_BRIDGE_MODEL/);
    });

    it("/durable shows the unset model instead of hiding the line", async () => {
        const command = commands.get("durable");
        assert.ok(command !== undefined, "/durable is not registered");
        let shown = "";
        await command.handler("", {
            ui: {
                notify: (message: string) => {
                    shown = message;
                },
            },
        } as never);
        assert.match(shown, /model: \(unset/);
        assert.match(shown, /DURABLE_BRIDGE_MODEL/);
    });
});
