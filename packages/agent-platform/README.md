# @your-org/agent-platform

The shared [Pi Durable](https://github.com/earendil-works/pi) harness for every project: one place that owns storage, the extension registry, provider identity, the execution environment, live settings, and the central report sink.

## What it gives every project

- **`createAgentHarness()`** — opens SQLite storage, installs the shared extensions, resumes interrupted work, and returns a `Harness`. No project repeats the boilerplate.
- **Shared extensions** — `CodingTools` (read/write/edit/bash) plus, when you pass `approvals`, a `beforeTool` gate that parks risky calls on the `platform.approval` signal until a person answers.
- **Shared signal kinds** — `Approval` and `JobDone`, defined once so every task and webhook in every project speaks the same schema-checked values.
- **Approval discovery** — `findApprovalRequests(graph)` reads pending approvals from a task graph (`harness.watchTaskGraph()`), so whatever shows the question needs no knowledge of the gate's key hashing.
- **Live settings** — `settingsFromFile(read)` returns getter-backed settings; change the source and the next request uses the new values, no reopen.
- **Central reports** — every faulted task, extension error, and storage failure reaches `onReport` once, tagged by kind. Feed `task_faulted` reports to your breaker.

## Usage

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { Approval, createAgentHarness, findApprovalRequests } from "@your-org/agent-platform";

const { harness } = await createAgentHarness({
    file: "./data/my-app.sqlite",
    attribution: { name: "my-app", url: "https://your-org.example" },
    approvals: {}, // park bash and write calls on the Approval signal; or pass your own isRisky
});

const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "openai", modelId: "gpt-5.2" } },
});

// Always pass a stable requestId from external entry points (webhooks, queues):
// a retry after a crash finds the same submission instead of submitting twice.
const settled = await (await root.submit(
    { type: "input", content: "Hello", requestId: "webhook:123" },
    BACKGROUND_CONTEXT,
)).wait(BACKGROUND_CONTEXT);

// Approvals, wherever a UI shows the question:
const graph = await harness.watchTaskGraph(BACKGROUND_CONTEXT);
graph.start(async (call) => {
    if (call.kind !== "value") return;
    for (const request of findApprovalRequests(call.value)) {
        const decision = await askThePerson(request); // { allow, note? }
        const result = await harness.signal(request.taskId, Approval, request.key, decision, BACKGROUND_CONTEXT);
        // "delivered", "duplicate" (a retry of the same delivery), "closed", ...
    }
});
```

## Rules for staying shared

- **Keep extension names stable.** Conversations store names, not code. `"approvals"` installed by this package must keep meaning the approval gate across projects and releases.
- **One process writes a storage at a time.** Apps that need to share one conversation history go through one host process; otherwise use separate files.
- **Send signal references, not payloads.** Values live in the task record.
- **Authenticate signal senders** in your host before calling `harness.signal()`; nothing checks who sends one.

## Layout

| File | Contents |
|---|---|
| `src/harness.ts` | `createAgentHarness()` — the one place every project opens a Harness |
| `src/settings.ts` | `PlatformSettings` and live `settingsFromFile()` |
| `src/signals.ts` | Shared signal kinds (`Approval`, `JobDone`) |
| `src/extensions/approvals.ts` | The `beforeTool` approval gate and `findApprovalRequests()` |
| `src/report.ts` | Central report sink |

## Demos

Runnable, no API key (scripted faux model), in `apps/example-chat`:

```bash
npm run demo:crash && npm run demo:resume   # kill mid-answer; reopen finishes the run, same submission
npm run demo:approve                       # the gate parks bash; the host approves by signal
npm run demo:deny                          # the gate blocks bash; the model sees the refusal
```
