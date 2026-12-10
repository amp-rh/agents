import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDataDir, defaultBridgeStorage, entryText, resolveServerModels } from "../src/index.ts";
import type { EntryRecord } from "@earendil-works/pi-durable";

function assistantEntry(content: string | { type: "text"; text: string }[]): EntryRecord {
    return {
        id: 1 as never,
        conversationId: 1 as never,
        kind: "pi.assistant",
        model: [{ role: "assistant", content, stopReason: "stop" }],
    } as unknown as EntryRecord;
}

describe("entryText", () => {
    it("extracts plain-string content", () => {
        assert.equal(entryText(assistantEntry("hello there")), "hello there");
    });

    it("joins the text blocks of block content and skips non-text blocks", () => {
        assert.equal(
            entryText(
                assistantEntry([
                    { type: "text", text: "one" },
                    { type: "toolCall", arguments: {}, id: "t", name: "bash" } as never,
                    { type: "text", text: "two" },
                ]),
            ),
            "one two",
        );
    });

    it("returns an empty string for no entry, no message, or empty content", () => {
        assert.equal(entryText(undefined), "");
        assert.equal(entryText({} as EntryRecord), "");
        assert.equal(entryText(assistantEntry([])), "");
    });
});

describe("agentDataDir / defaultBridgeStorage", () => {
    const savedXdg = process.env.XDG_DATA_HOME;

    it("prefers XDG_DATA_HOME and nests the bridge storage under it", () => {
        process.env.XDG_DATA_HOME = "/tmp/some-xdg";
        try {
            assert.equal(agentDataDir(), "/tmp/some-xdg");
            assert.equal(defaultBridgeStorage(), "/tmp/some-xdg/durable-bridge/durable-bridge.sqlite");
        } finally {
            if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
            else process.env.XDG_DATA_HOME = savedXdg;
        }
    });

    it("uses the conventional per-user data directory otherwise", () => {
        assert.ok(defaultBridgeStorage().startsWith(agentDataDir()), "storage must live under the data dir");
    });
});

describe("resolveServerModels", () => {
    const dir = mkdtempSync(join(tmpdir(), "platform-models-"));

    after(() => rmSync(dir, { recursive: true, force: true }));

    function writeConfig(name: string, value: object): string {
        const path = join(dir, name);
        writeFileSync(path, JSON.stringify(value));
        return path;
    }

    it("registers built-in pi-ai providers by id, and all of them for 'all'", () => {
        const openaiOnly = resolveServerModels({ providers: ["openai"] });
        assert.ok(openaiOnly.models.getModels("openai").length > 0);
        assert.equal(
            openaiOnly.models.getModels("anthropic").length,
            0,
            "a provider is registered only when requested",
        );

        const everything = resolveServerModels({ providers: ["all"] });
        assert.ok(everything.models.getModels("anthropic").length > 0);
        assert.ok(everything.models.getModels("google").length > 0);
    });

    it("builds a custom endpoint from a config file, with key auth from an env var", () => {
        const config = writeConfig("models.json", {
            providers: {
                "my-gateway": {
                    baseUrl: "https://gateway.example.com/v1",
                    api: "openai-completions",
                    apiKeyEnv: "MY_GATEWAY_KEY",
                    models: [{ id: "glm-5-3", reasoning: true, contextWindow: 1_048_576, maxTokens: 131_072 }],
                },
            },
        });
        const { models } = resolveServerModels({ modelsConfig: config });
        const [model] = models.getModels("my-gateway");
        assert.ok(model !== undefined, "custom model missing from the catalog");
        assert.equal(model.id, "glm-5-3");
        assert.equal(model.baseUrl, "https://gateway.example.com/v1");
        assert.equal(model.reasoning, true);
        assert.equal(model.contextWindow, 1_048_576);
    });

    it("defaults the env var and api, and rejects bad configs with clear errors", () => {
        const { models } = resolveServerModels({
            modelsConfig: writeConfig("defaults.json", {
                providers: { gateway: { baseUrl: "https://g.example/v1", models: [{ id: "m" }] } },
            }),
        });
        assert.ok(models.getModels("gateway").length > 0); // apiKeyEnv defaults to GATEWAY_API_KEY

        assert.throws(
            () => resolveServerModels({ modelsConfig: writeConfig("no-base.json", { providers: { x: { models: [{ id: "m" }] } } }) }),
            /needs a baseUrl/,
        );
        assert.throws(
            () =>
                resolveServerModels({
                    modelsConfig: writeConfig("bad-api.json", {
                        providers: { x: { baseUrl: "https://x.example", api: "nope", models: [{ id: "m" }] } },
                    }),
                }),
            /api "nope" is not supported/,
        );
        assert.throws(
            () => resolveServerModels({ modelsConfig: writeConfig("empty.json", { providers: { x: { baseUrl: "https://x.example", models: [] } } }) }),
            /declares no models/,
        );
        assert.throws(() => resolveServerModels({ modelsConfig: join(dir, "missing.json") }), /not readable JSON/);
        assert.throws(() => resolveServerModels({ modelsConfig: writeConfig("bare.json", {}) }), /needs a "providers" object/);
    });

    it("registers the scripted faux provider for tests", () => {
        const { models, faux } = resolveServerModels({ faux: true });
        assert.ok(faux !== undefined);
        assert.ok(models.getModels("faux").length > 0);
    });

    it("registers nothing by default: hosts opt into providers explicitly", () => {
        const { models, faux } = resolveServerModels();
        assert.equal(faux, undefined);
        assert.equal(models.getModels("openai").length, 0);
    });
});
