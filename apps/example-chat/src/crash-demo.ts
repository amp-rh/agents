/**
 * Crash-recovery demo: no API key needed (faux provider).
 *
 *   1. `crash`  - submits an input, lets the answer stream, then kills the
 *      process mid-answer with `process.exit(1)`: no close, no cleanup.
 *   2. `resume` - reopens the same SQLite storage, submits the same
 *      requestId (finds the same submission, never a second one), and waits.
 *      The interrupted request counts as a failed attempt and is retried
 *      after its backoff; the answer completes, and the transcript keeps
 *      the aborted partial from the crashed attempt.
 *
 * Run:
 *   node --experimental-strip-types src/crash-demo.ts crash    # starts a fresh cycle (new DB)
 *   node --experimental-strip-types src/crash-demo.ts resume
 */
import { rmSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { createAgentHarness } from "@your-org/agent-platform";
import { createFauxModels, FAUX_MODEL, fauxAssistantMessage } from "./faux-models.ts";

const context = BACKGROUND_CONTEXT;
const file = new URL("../../../data/crash-demo.sqlite", import.meta.url).pathname;
const requestId = "crash-demo";
const prompt = "Tell me a story.";
const story = [
    "Once there was a lighthouse keeper named Mara who tended a light on a thin island of rock.",
    "Every night she climbed one hundred and thirty steps, lit the lamp, and watched the sea.",
    "One winter a storm came in from the north, and a small freighter signaled distress.",
    "Mara kept the lamp burning through the gale, and the freighter found the channel.",
    "In the morning the crew rowed to the island to thank her, bringing coffee and bread.",
    "They stayed until the sea calmed, and one of them, a mechanic, fixed the keeper's old radio.",
    "The keeper had not heard another voice on that radio in eleven years.",
    "From then on, each night after lighting the lamp, she called the freighter's port and said good evening.",
].join(" ");

async function open() {
    // ~260 tokens streamed at 60 tokens/s: the crash below lands mid-answer.
    const { models } = createFauxModels([fauxAssistantMessage(story)], { tokensPerSecond: 60 });
    return createAgentHarness({
        file,
        models,
        attribution: { name: "example-chat", url: "https://your-org.example" },
    });
}

function textOf(entry: EntryRecord): string {
    const message = entry.model?.[0];
    if (message === undefined) return "";
    if (typeof message.content === "string") return message.content;
    return message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join(" ");
}

const command = process.argv[2] ?? "crash";

if (command === "crash") {
    // A fresh cycle: a crash against an already-answered requestId finds the settled
    // submission instead of starting a run, so start from an empty storage.
    rmSync(file, { force: true });
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
    const { harness } = await open();
    const root = await harness.root(context, { agent: { model: FAUX_MODEL } });
    const submission = await root.submit({ type: "input", content: prompt, requestId }, context);
    console.log(`admitted submission ${submission.id}; the answer is streaming...`);
    setTimeout(() => {
        console.log("\nCRASH: killing the process mid-answer (no close, no cleanup).");
        console.log("Run `resume` to reopen the storage and finish the run.\n");
        process.exit(1); // a hard crash: nothing is awaited, nothing is cleaned up
    }, 1_500);
} else if (command === "resume") {
    const { harness } = await open();
    const root = await harness.root(context); // the same conversation, with its stored agent

    // The same requestId finds the submission the crash left; it is never submitted twice.
    const submission = await root.submit({ type: "input", content: prompt, requestId }, context);
    console.log(`reopened: found the same submission ${submission.id}`);
    console.log("resuming the interrupted request (it retries after its backoff)...\n");

    const settled = await submission.wait(context);
    if (settled.status === "done" && settled.type === "input") {
        const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
        const text = answer !== undefined ? textOf(answer) : "";
        console.log(`answer (${text.length} chars): ${text.slice(0, 120)}...\n`);
    }

    console.log("transcript as stored (the crashed attempt's partial is kept, aborted):");
    const page = await root.entries({ order: "ascending" }, 100, undefined, context);
    for (const entry of page.items) {
        const message = entry.model?.[0];
        const stop = message !== undefined && "stopReason" in message ? ` (stopReason: ${message.stopReason})` : "";
        const text = textOf(entry);
        console.log(`  ${entry.kind}${stop}${text !== "" ? `: ${text.slice(0, 60)}${text.length > 60 ? "..." : ""}` : ""}`);
    }
    await harness.close(context);
} else {
    console.error(`unknown command: ${command} (use "crash" or "resume")`);
    process.exit(2);
}
