# Changelog

Pi shows entries from this file after a package update when the `version`
field in `package.json` increases. Install this repository through git
(`pi install git:github.com/amp-rh/agents.git`) and run `pi update --extensions`
to reconcile.

## [1.0.11] - 2026-12-11

- An unconfigured bridge now explains itself. With no `DURABLE_BRIDGE_MODEL`
  and no `--faux`, every operation fails up front with the fix in the message
  (the server's "no model configured" stderr never reached pi callers before,
  so a missing model looked like a crashed server: "durable server exited
  (code 2)"). The shared client attaches the server's dying stderr tail to
  its exit error, so any bad flag or storage path is self-diagnosing too,
  and `/durable` shows the unset model instead of hiding the line.
- The pull-request convention is documented (AGENTS.md, README pointer,
  `.github/PULL_REQUEST_TEMPLATE.md` checklist: gates run locally, linked
  issue, manual-verification note for bridge/server changes).

## [1.0.10] - 2026-12-10

- Deep review pass for GitHub readiness. The three shipped extensions
  (bridge, gate, example) are now typed against pi's real ExtensionAPI
  (a type-only import; nothing added to production installs) instead of
  hand-rolled structural shims, and every registered tool carries the UI
  label and structured `details` pi's tool-result contract expects.
- CI now typechecks what it ships: the pi bridge app gets its own
  tsconfig, and a root tsconfig covers extensions/, test/, and scripts/
  (previously typechecked by nobody).
- Regression test guarding the result op's commit idempotency: polling a
  settled submission never appends duplicate answers to its conversation
  (the settled record's stable id makes every commit an in-place update).
- Repo hygiene: duplicate layout row removed, stale `npm test` and
  package-description op lists corrected, `npm run backup` documented,
  package metadata (license/repository/homepage) filled in, and the
  agent-platform package version aligned with the release history.

## [1.0.9] - 2026-12-10

- Sharpen durable_configure's model: null guidance: clearing leaves the
  thread without a model (no_model), it does not reset to a default.

## [1.0.8] - 2026-12-10

- Per-thread configure: configure { model, conversationId? } re-models a
  single conversation (a fork) instead of the root; existing forks keep
  their fork-time model either way, since a conversation pins its model
  at fork time. The response echoes which conversation was re-modeled.

## [1.0.7] - 2026-12-10

- `npm run backup` (scripts/backup-storage.ts): safe storage backups.
  The source is opened read-only (a viewer) and VACUUM INTO copies one
  committed snapshot - safe while the durable server has the storage
  open - and the copy is verified with PRAGMA quick_check. Timestamped
  destinations, never overwritten; `--keep N` prunes older backups.
- docs/security.md: the threat model - assets, trust boundaries, what
  the per-spawn token does and does not buy, the hardening checklist.
- ADR 0004: the fail-open headless permission-gate posture - why the
  default is usability, when to set PI_GATE=closed, and where the real
  durable safety for unattended work lives (parked approvals outlive
  the session).

## [1.0.6] - 2026-12-10

- Reports op: fault reports a harness emits - faulted tasks, extension and
  host errors, storage failures - now reach a bounded in-memory book wired
  from `onReport` and are served through `reports { clear? }`, newest first
  with the error text and task identity; `status` carries the fault count.
  `describeReport`/`reportErrorText` (exported) format a report as one line;
  `createReportBook` builds a book for any embedder. Reports are per-run
  (in-memory): storage survives restarts, faults do not.

## [1.0.5] - 2026-12-10

- Multi-conversation ops: the durable agent is no longer one reserved
  root thread. `conversations` lists every thread in the storage
  (newest first, root flagged, backend cursors for paging), `fork`
  creates a new conversation inheriting a source's history and model,
  and `submit` takes a `conversationId` to run a task on that thread —
  fork one per project and each keeps its own persistent context while
  sharing storage, approvals, and usage. Forks inherit the source's
  current model; `configure` remains root-scoped.

## [1.0.4] - 2026-12-10

- The NDJSON protocol client now lives in the package
  (`createDurableBridgeClient`, packages/agent-platform/src/client.ts):
  the pi extension imports it instead of hand-rolling the protocol, so
  the wire format has exactly two tested homes — the client and the
  server's ops table. New: notifications (update lines tagged with the
  request id), per-request options (timeout, onUpdate), and robust
  handoff between close and respawn, all covered by a new test suite.
- `submit` with `wait: true` streams progress: while the run works, every
  entry the conversation commits (the answer as it grows, tool results)
  is emitted as an `{id, update}` line before the request's response;
  the extension turns them into the tool's partial results, so a long
  durable run shows live progress in pi.

## [1.0.3] - 2026-12-10

- The bridge server gains a `configure` op: change the durable agent's
  model on a live storage instead of hitting the pinned-at-creation
  foot-gun (null clears; runs then answer no_model until set).
- The server can now require a per-spawn token (`--token`): started
  with one, every request must carry it or it is rejected before the
  op runs. The pi extension generates a random token per process and
  includes it on every request.

## [1.0.2] - 2026-12-10

- The permission gate joins extensions/ as the first permanent custom
  extension: interactive confirmation for destructive bash, protected
  writes, and tools declaring destructiveHint — and for durable_decide
  allows, pairing with the server-side approval gate. /gate toggles
  on | off | closed; PI_GATE sets the mode for headless sessions
  (fail-open by default, PI_GATE=closed to refuse what it cannot ask).

## [1.0.1] - 2026-12-10

- Sources directory: the repository now carries `sources/` (gitignored) for
  git remotes used to test package installation locally.

## [1.0.0] - 2026-12-10

- The durable bridge as a pi package: one visible `durable` router tool over
  callable-only sub-tools (`submit`, `result`, `approvals`, `decide`,
  `status`, `usage`), served by a server process that owns its SQLite storage.
- Model-agnostic server: built-in pi-ai providers (`--provider`), custom
  OpenAI-compatible or Anthropic endpoints (`--models-config`), scripted
  `--faux` for tests. Platform-conventional storage defaults
  (`$XDG_DATA_HOME`/`~/.local/share`/`%APPDATA%`).
- The crash-safe approvals gate parks risky tool calls on the shared
  `platform.approval` signal; hosts read pending approvals from the task
  graph, no key hashing duplicated.
- `npm run verify`: lint, typecheck, 22 tests. Containerized acceptance test
  (container/) and its runtime-free rehearsal: a fresh pi agent installs and
  a second session uses the tools.
