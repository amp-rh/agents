import { homedir } from "node:os";
import { join } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";

/**
 * The text of a transcript entry the model wrote (an answer or a tool
 * result), "" when it has none or carries no text blocks. Shared by hosts
 * that need to show or forward an answer as plain text.
 */
export function entryText(entry: EntryRecord | undefined): string {
    const message = entry?.model?.[0];
    if (message === undefined) return "";
    if (typeof message.content === "string") return message.content;
    return message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join(" ");
}

/**
 * A platform-appropriate per-user data directory: `$XDG_DATA_HOME` or
 * `~/.local/share` on POSIX, `%APPDATA%` on Windows. Falls back to the home
 * directory when the platform reports neither.
 */
export function agentDataDir(): string {
    if (process.platform === "win32") {
        return process.env.APPDATA ?? homedir();
    }
    return process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share");
}

/** Default storage of a standalone durable server: `<data>/durable-bridge/durable-bridge.sqlite`. */
export function defaultBridgeStorage(): string {
    return join(agentDataDir(), "durable-bridge", "durable-bridge.sqlite");
}
