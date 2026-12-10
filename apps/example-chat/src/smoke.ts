/**
 * Smoke test: no model, no API key. Proves the durable layer:
 *
 *   open → root created → close → reopen → same root conversation ID
 *
 * Run: node --experimental-strip-types src/smoke.ts
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgentHarness } from "@your-org/agent-platform";

const context = BACKGROUND_CONTEXT;
const file = new URL("../../../data/example-smoke.sqlite", import.meta.url).pathname;

const first = await createAgentHarness({ file, attribution: { name: "example-chat", url: "https://your-org.example" } });
const root1 = await first.harness.root(context);
const id1 = root1.id;
await first.harness.close(context);
console.log("first open: root", id1);

const second = await createAgentHarness({ file, attribution: { name: "example-chat", url: "https://your-org.example" } });
const root2 = await second.harness.root(context);
const id2 = root2.id;
await second.harness.close(context);
console.log("reopen:     root", id2);

if (id1 !== id2) {
    console.error("FAIL: root conversation did not survive the restart");
    process.exit(1);
}
console.log("OK: same root conversation after close and reopen");
