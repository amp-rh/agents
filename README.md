# agents

Durable agent infrastructure: a portable, self-contained harness base for
[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi) that any
project can open with a single call, plus the apps built on it.

The harness base — `@your-org/agent-platform` — owns the parts every durable
agent needs once: SQLite storage, the extension registry, provider identity,
per-conversation execution environments, live settings, a crash-safe
approval gate, and a central fault-report sink.

## Installation

Requires Node.js 22.6+ (native TypeScript stripping; `node:sqlite`).

```bash
git clone <this-repo> agents
cd agents
npm install    # workspaces: agent-platform and every app
npm run verify # lint + typecheck + tests
```

## Quick start

Run the durability demo with no API key (it answers from a scripted faux model):

```bash
# Kill the process mid-answer, then finish the run from the retry on reopen:
npm run demo:crash && npm run demo:resume

# A risky tool call parks until a person answers by signal:
npm run demo:approve
```

Open a harness in your own app — the single entrypoint:

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { createAgentHarness, defineExtension, defineTool } from "@your-org/agent-platform";

const { harness } = await createAgentHarness({
    file: "./data/my-app.sqlite",
    attribution: { name: "my-app", url: "https://example.com" },
});

const root = await harness.root(BACKGROUND_CONTEXT);
const settled = await (
    await root.submit({ type: "input", content: "Hello", requestId: "greeting-1" }, BACKGROUND_CONTEXT)
).wait(BACKGROUND_CONTEXT);
```

Custom tools and extensions are defined with the re-exported pi-durable
builders and passed to `createAgentHarness({ extensions: [...] })`; see
[`packages/agent-platform/README.md`](packages/agent-platform/README.md).

## Features

- **Durable by construction** — every conversation, run, tool call, and approval is committed before it
  is shown; killed processes resume their interrupted work on the next open.
- **Single entrypoint** — `createAgentHarness()` and the facade re-exports; a new project needs no
  pi-durable boilerplate.
- **Approval gate** — `beforeTool` hook parks risky calls on a typed signal until answered; hosts read
  pending approvals from the task graph with `findApprovalRequests()`.
- **Live settings** — getter-backed settings read from your source at each use, no reopen.
- **Central reporting** — one `onReport` sink for faulted tasks, extension errors, and storage failures.
- **Served to pi by default** — the global `durable` extension
  (`apps/pi-durable-bridge/`, symlinked into `~/.pi/agent/extensions/`) exposes the harness as
  one router tool over stdio JSON to a server process that owns the storage; see
  [`packages/agent-platform/src/server.ts`](packages/agent-platform/src/server.ts) for the op
  protocol (`submit` with `wait` and optional `conversationId`, `result`, `conversations`, `fork`, `approval_requests`, `decide`, `status`, `usage`, `reports`, `configure` — root by default, or one thread); started with `--token`, the server rejects requests without it; a `wait: true` submit streams `{id, update}` progress lines before its response, and `createDurableBridgeClient` in the package speaks the whole protocol, so embedders never re-implement it.

## Requirements

- Node.js 22.6+
- An API key only for real-model examples (`OPENAI_API_KEY`); everything else runs offline

## Testing

```bash
npm test          # unit tests (node:test): faux model, temp storages, nothing real
npm run verify    # what CI runs: lint + typecheck + tests
npm run smoke     # persistence smoke test: open, close, reopen, same conversation
npm run backup     # safe storage backup (verified, safe against a live server)
```

## Development

Installing the bridge on a machine (the repo is a [Pi package](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)):

```bash
pi install git:github.com/amp-rh/agents.git   # from GitHub
pi update --extensions                  # after you push: reconciles + reinstalls
```

Or, from a checkout: `npm ci && npm run bridge:install` (symlink; live edits).
Pi shows `CHANGELOG.md` entries after an update when `package.json`'s version
increases.

Real runs need a model: the server refuses to start without one, so export
`DURABLE_BRIDGE_MODEL="provider/model-id"` (plus `--provider <name>` or
`--models-config <path>` in `DURABLE_BRIDGE_ARGS`; `--faux` serves scripted
answers). An unconfigured bridge rejects its first operation with that fix in
the message, and the `/durable` command shows the current configuration.

The repo doubles as the **base setup for the harness**: your own extensions
(`extensions/*.ts`), skills (`skills/*/SKILL.md`), prompt templates
(`prompts/*.md`), and themes (`themes/*.json`) load from their directories
into every session on every machine that installed the package — see
[`AGENTS.md`](AGENTS.md) for each slot's format.

Layout and durable-system rules are in [`AGENTS.md`](AGENTS.md). Design
decisions are recorded in [`docs/adr/`](docs/adr/):

- [ADR-0001: Single-entrypoint harness base](docs/adr/0001-single-entrypoint-harness-base.md)
- [ADR-0002: AgentReady alignment](docs/adr/0002-agentready-alignment.md)
- [ADR-0003: Portable, model-agnostic bridge](docs/adr/0003-portable-model-agnostic-bridge.md)
- [ADR-0004: Fail-open headless permission gate](docs/adr/0004-headless-gate-posture.md)

Security posture and threat model: [docs/security.md](docs/security.md).

Conventional commits (`feat:`, `fix:`, `docs:`, ...) in commits and PR
titles; the pull-request checklist lives in
[`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md), the
full convention in [`AGENTS.md`](AGENTS.md). To add a project, create
`apps/<name>/`; to add shared tooling, a package under `packages/` with an ADR.
The repository is scored by the
[AgentReady](https://github.com/ambient-code/agentready) rubric in CI.

## License

MIT — see [LICENSE](LICENSE).
