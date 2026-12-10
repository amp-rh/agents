import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settingsFromFile, type SettingsSource } from "../src/index.ts";

describe("settingsFromFile", () => {
    it("uses defaults for absent fields", () => {
        const settings = settingsFromFile(() => ({}));
        assert.equal(settings.followUpMode, "one-at-a-time");
        assert.equal(settings.steeringMode, "one-at-a-time");
        assert.equal(settings.retryMaxRetries, 3);
        assert.equal(settings.compactionReserveTokens, 16_384);
        assert.equal(settings.compactionKeepRecentTokens, 20_000);
        assert.equal(settings.compactionBackgroundTokens, 32_768);
        assert.equal(settings.progressPersistWithinMs, 1_000);
    });

    it("passes through only the fields the source sets", () => {
        const settings = settingsFromFile(() => ({ retryMaxRetries: 0 }));
        assert.equal(settings.retryMaxRetries, 0);
        assert.equal(settings.followUpMode, "one-at-a-time"); // untouched default
    });

    it("reads live: the next getter call sees a change without reopening", () => {
        let source: SettingsSource = { followUpMode: "one-at-a-time" };
        const settings = settingsFromFile(() => source);
        assert.equal(settings.followUpMode, "one-at-a-time");
        source = { followUpMode: "all" }; // the settings file changed
        assert.equal(settings.followUpMode, "all");
    });

    it("falls back to defaults when the source throws", () => {
        const settings = settingsFromFile(() => {
            throw new Error("settings file unreadable");
        });
        assert.equal(settings.retryMaxRetries, 3);
    });
});
