/**
 * Approval-gate demo, end to end: no API key needed (faux provider).
 *
 * The conversation has the coding tools and the shared approval gate, so a
 * `bash` call parks on the `platform.approval` signal until a person answers.
 * The scriptable model asks for `bash`; this host watches the task graph for
 * the parked call, asks you, and delivers the decision with `harness.signal()`.
 *
 * Run (interactive):
 *   node --experimental-strip-types src/approvals.ts
 * Run (scripted):
 *   node --experimental-strip-types src/approvals.ts approve
 *   node --experimental-strip-types src/approvals.ts deny
 */
import * as readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { Approval, createAgentHarness, findApprovalRequests, type ApprovalRequest } from "@your-org/agent-platform";
import { createFauxModels, FAUX_MODEL, fauxAssistantMessage, fauxToolCall } from "./faux-models.ts";

const command = process.argv[2];

const { models } = createFauxModels([
    // Turn 1: the model calls bash; the gate parks the call before it runs.
    fauxAssistantMessage([fauxToolCall("bash", { command: "date" })], { stopReason: "toolUse" }),
    // Turn 2: whatever the tool result says, the model wraps up.
    fauxAssistantMessage("That was the bash call; it is settled now."),
]);

const context = BACKGROUND_CONTEXT;
const file = new URL("../../../data/approvals-demo.sqlite", import.meta.url).pathname;
const { harness } = await createAgentHarness({
    file,
    models,
    approvals: {}, // install the shared gate: bash and write calls need a person
    attribution: { name: "example-chat", url: "https://your-org.example" },
});

const root = await harness.root(context, { agent: { model: FAUX_MODEL } });

// Attach the task graph before submitting, then resolve on the first parked call.
let parked: ((request: ApprovalRequest) => void) | undefined;
const approval = new Promise<ApprovalRequest>((resolve) => (parked = resolve));
const graph = await harness.watchTaskGraph(context);
graph.start(async (call) => {
    if (call.kind !== "value") return;
    const [request] = findApprovalRequests(call.value);
    if (request !== undefined) parked?.(request);
});

console.log("submitting: the model will ask for bash; the gate should park it...");
// A unique request per invocation, so reruns start a fresh run instead of finding
// the previous, already-answered submission (idempotency has its own demo).
const submitted = await root.submit(
    { type: "input", content: "Run the date command with bash and tell me what it printed.", requestId: `approvals-demo:${Date.now()}` },
    context,
);

const request = await approval;
console.log(`\napproval required for task ${request.taskId} (key ${request.key}).`);
await graph.stop();

const decision =
    command === "approve"
        ? { allow: true }
        : command === "deny"
          ? { allow: false, note: "denied by the demo's argument" }
          : await (async () => {
                const rl = readline.createInterface({ input: stdin, output: stdout });
                const line = (await rl.question("Approve the bash call? [y/N] ")).trim().toLowerCase();
                rl.close();
                return line === "y" ? { allow: true } : { allow: false, note: "denied at the prompt" };
            })();

// Nothing checks who sends a signal: authenticate senders in a real host.
const result = await harness.signal(request.taskId, Approval, request.key, decision, context);
console.log(`signal delivered: ${result}\n`);

const settled = await submitted.wait(context);
if (settled.status === "done" && settled.type === "input") {
    const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    const message = answer?.model?.[0];
    const text =
        typeof message?.content === "string"
            ? message.content
            : (message?.content ?? [])
                  .filter((block): block is { type: "text"; text: string } => block.type === "text")
                  .map((block) => block.text)
                  .join(" ");
    console.log(`answer: ${text}`);
} else if (settled.status === "unanswered") {
    console.error(`unanswered (${settled.reason})`);
    process.exitCode = 1;
}

console.log("\ntranscript of this run (the tool result, or the block the model saw, is in the middle):");
const record = await submitted.status(context);
const from = record.status === "queued" ? undefined : record.entry;
const page = await root.entries({ minEntryId: from, order: "ascending" }, 100, undefined, context);
for (const entry of page.items) {
    const message = entry.model?.[0];
    const role = message !== undefined && "role" in message ? ` ${message.role}` : "";
    console.log(`  ${entry.kind}${role}`);
}
await harness.close(context);
