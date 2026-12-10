# ADR-0001: Single-entrypoint harness base

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

Multiple projects need durable agents: crash-safe runs, parked approvals,
signals, forkable conversations. pi-durable provides the runtime but its
options surface (storage, registry, identity, env, settings, onReport) is
large and easy to get subtly wrong (single writer per storage, stable
extension names, idempotent `requestId`s). We also want each dependent
project to import one package, not repeat boilerplate, and to have a clear
place to add custom tools later. The pi coding agent is a separate runtime:
bridging it to durable state is a bridge problem, not a reason to change the
base.

## Decision

`packages/agent-platform` is the portable, self-contained harness base:

1. **One entrypoint.** `createAgentHarness(options)` opens storage, installs
   the shared registry, applies identity/env/settings, resumes interrupted
   work, and returns the `Harness`. Nothing else in a dependent project calls
   pi-durable setup APIs directly.

2. **One import site.** The pi-durable builders (`defineTool`,
   `defineExtension`, `defineSignal`, `defineDoc`, `defineTask`, `hook`,
   `section`, `wrapTool`, `createRegistry`) are re-exported from
   `agent-platform`'s index. Custom tools are defined with them and passed in
   `createAgentHarness({ extensions: [...] })` / `approvals` / `models`.

3. **Growth path that does not fork the base.**
   - A new project = a new `apps/<name>/` workspace (own storage, own
     extensions passed as options).
   - A new cross-project tool = a package under `packages/` that exports an
     `Extension` consumed as an option; it graduates into the base only with
     an ADR.
   - Serving durable tooling to other agent CLIs (pi): a global extension with
     one visible router tool over codemode-exposed sub-tools
     (`ctx.executeTool`), talking to a server process that owns the storage.
     The base stays embeddable; the bridge is a consumer.

4. **Storage ownership is per process.** The base opens SQLite at a given
   path; only that process may write it. Any host that shares durable state
   with another runtime (CLI, web) must do so through one owning process
   (server or MCP), never by opening the same file twice.

## Consequences

- pi-durable API drift is absorbed in `harness.ts` (as in the 1.8.0 fixes:
  `opt()` not `.optional()`, `QueueMode` naming, storage signature).
- The base's extension names (`coding`, `approvals`, signal kinds
  `platform.*`) are a stored, public contract: changing them strands stored
  conversations.
- Demos and apps depend only on the facade; they keep compiling if pi-durable
  moves, as long as the facade signatures hold.
