/**
 * Minimal app on the shared agent platform.
 *
 * Proves the two promises that make the platform worth sharing:
 *
 * 1. Durable: the conversation lives in SQLite. Kill this process mid-answer
 *    (Ctrl-C), run it again with the same request ID, and `submit()` returns
 *    the existing submission; `harness.resume()` (inside createAgentHarness)
 *    continues the run the crash left unfinished.
 * 2. Idempotent: `requestId` means a retried submit never double-submits.
 *
 * Usage:
 *   node --experimental-strip-types src/main.ts "your question"
 *   node --experimental-strip-types src/main.ts            # default question
 *
 * Uses OpenAI when OPENAI_API_KEY is set; set MODEL to choose another.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { createAgentHarness } from "@your-org/agent-platform";

const context = BACKGROUND_CONTEXT;
const file = new URL("../../../data/example-chat.sqlite", import.meta.url).pathname;
const prompt = process.argv[2] ?? "What is the capital of France? Answer in one sentence.";
const requestId = `example:${prompt}`;

const { harness } = await createAgentHarness({
    file,
    attribution: { name: "example-chat", url: "https://your-org.example" },
    onReport: (report) => {
        if (report.kind === "storage_failed") {
            console.error("Storage failed; reopen to recover:", report.error);
        }
    },
});

const root = await harness.root(context, {
    agent: { model: { provider: "openai", modelId: process.env.MODEL ?? "gpt-5.2" } },
});

// A restart with the same request ID finds the same submission instead of
// submitting twice; the answer is appended if the run was interrupted.
const submission = await root.submit({ type: "input", content: prompt, requestId }, context);
const settled = await submission.wait(context);

if (settled.status === "done" && settled.type === "input") {
    const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    console.log(answer?.model?.[0]?.content ?? "(no answer text)");
} else if (settled.status === "unanswered") {
    console.error(`Unanswered (${settled.reason}): submit a continue or a new input.`);
    process.exitCode = 1;
}

await harness.close(context);
