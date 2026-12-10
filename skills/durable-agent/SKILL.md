---
name: durable-agent
description: Delegate long-running, restartable, or approval-gated work to the persistent durable agent through the durable tool. Use when a task should keep running across sessions or crashes, needs a person's decision on risky tool calls, or tracks its own token and cost accounting.
---

# Durable agent

The `durable` tool routes to a crash-safe agent whose conversations live in
its own storage, owned by a separate server process. One operation per call,
arguments in `args`:

- **submit** — `{ request_id, message, conversation_id?, wait? }`. Returns
  immediately; the run may park for approval. Never invent a request_id
  twice: it is the idempotency key, and resending it returns the existing
  submission instead of starting another run. `conversation_id` picks which
  thread runs the task (default: the root conversation). With `wait: true`
  the call stays open and streams progress (the answer as it grows, tool
  activity) before returning the settled result — fine for long runs you
  will babysit anyway; use it for short, expected answers, and
  submit/result separately for anything that may park.
- **result** — `{ request_id }`. Poll until `status: "done"` (the answer is in
  `answer`) or `unanswered` (with its `reason`).
- **conversations** — list the durable agent's persistent threads, newest
  first (the root is flagged `"root": true`); those ids are submit's
  `conversation_id`.
- **fork** — `{ conversation_id?, at? }`: create a new thread inheriting the
  source's history (through its newest entry, or the entry `at`) and model.
  Fork one thread per project so each keeps its own context while sharing
  one storage with shared approvals and usage.
- **approvals** — list parked tool calls waiting for a person's decision.
- **decide** — `{ task_id, key, allow, note? }` from that list. Ask the user
  before allowing anything destructive; pass their words in `note` when
  refusing.
- **status** / **usage** — live runs, open submissions (with their fault
  count), token and cost totals.
- **reports** — fault reports the server has seen this run: faulted tasks,
  extension and host errors, newest first, empty when all is well. Check when a
  run settles `faulted` or the server misbehaves; `clear: true` empties the
  stored list after reading (the running total is kept).
- **configure** — `{ model, conversation_id? }`: change a conversation's
  model (e.g. when runs answer `no_model` because the configured one is
  wrong or gone); `model: null` clears. The root by default;
  `conversation_id` re-models that thread alone. Forks keep the model they
  inherited at fork time either way.

Workflow: submit → approvals (if the user hasn't already decided) → decide →
result. The durable conversation keeps its memory and pins its model from
when it was created, so a task_id resumes rather than restarts after any
crash, including yours.
