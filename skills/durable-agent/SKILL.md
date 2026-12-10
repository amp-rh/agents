---
name: durable-agent
description: Delegate long-running, restartable, or approval-gated work to the persistent durable agent through the durable tool. Use when a task should keep running across sessions or crashes, needs a person's decision on risky tool calls, or tracks its own token and cost accounting.
---

# Durable agent

The `durable` tool routes to a crash-safe agent whose conversations live in
its own storage, owned by a separate server process. One operation per call,
arguments in `args`:

- **submit** — `{ request_id, message }`. Returns immediately; the run may
  park for approval. Never invent a request_id twice: it is the idempotency
  key, and resending it returns the existing submission instead of starting
  another run. Use `wait: true` only for short, expected answers.
- **result** — `{ request_id }`. Poll until `status: "done"` (the answer is in
  `answer`) or `unanswered` (with its `reason`).
- **approvals** — list parked tool calls waiting for a person's decision.
- **decide** — `{ task_id, key, allow, note? }` from that list. Ask the user
  before allowing anything destructive; pass their words in `note` when
  refusing.
- **status** / **usage** — live runs, open submissions, token and cost totals.
- **configure** — `{ model }`: change the durable agent's model (e.g. when
  runs answer `no_model` because the configured one is wrong or gone);
  `model: null` clears.

Workflow: submit → approvals (if the user hasn't already decided) → decide →
result. The durable conversation keeps its memory and pins its model from
when it was created, so a task_id resumes rather than restarts after any
crash, including yours.
