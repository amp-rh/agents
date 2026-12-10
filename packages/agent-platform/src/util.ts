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
