# AGENTS.md

Durable agent infrastructure monorepo: a shared, portable harness base
(`@your-org/agent-platform`) for `@earendil-works/pi-durable`, plus apps.

## Layout

| Path | Contents |
|---|---|
| `packages/agent-platform/` | The harness base. **Single entrypoint:** `createAgentHarness()`; builders (`defineTool`, `defineExtension`, `defineSignal`, `defineDoc`, `defineTask`, `hook`, `section`, `wrapTool`) are re-exported from `src/index.ts` — import from this package, not from pi-durable. `src/server.ts` is the durable server: the process that owns a storage and serves ops over stdio JSON. |
| `apps/example-chat/` | Demo app: chat, crash/resume, approvals gate end to end (scripted faux model, no API key). |
| `apps/pi-durable-bridge/` | The pi extension: one visible `durable` router tool over codemode sub-tools (`submit`, `result`, `conversations`, `fork`, `approvals`, `decide`, `status`, `usage`, `reports`, `configure`), spawning-and-sharing one durable server as a child that owns the storage (token-locked, spawned through the shared `createDurableBridgeClient` from `packages/agent-platform/src/client.ts` — the protocol lives in exactly two tested places); `wait: true` submits stream progress (`{id, update}` lines: each entry the conversation commits) into the tool's partial results; `conversations` lists the storage's threads (newest first, root flagged) and `fork` creates a new conversation inheriting a source's history and model — a `conversationId` in `submit` runs a task on that thread, so each project can have its own persistent agent conversation. |
| `extensions/` | **Your custom pi extensions.** Drop a `.ts` here; the package manifest loads `./extensions/*.ts` in every session. `example.ts` is the annotated template; `gate.ts` is the first permanent resident — the permission gate (`/gate on \| off \| closed`, `PI_GATE` for headless modes). |
| `skills/` | **Your custom skills** (see skills/durable-agent for the format): directories with a `SKILL.md`, loaded via `./skills/*`. |
| `prompts/`, `themes/` | Placeholder slots your prompt templates (`*.md`) and themes (`*.json`) will load from. |
| `container/` | The containerized acceptance test (`Dockerfile`, `test-pi-bridge.sh`) and its runtime-free rehearsal (`rehearsal.sh`). |
| `scripts/` | `install-pi-bridge.ts` (`npm run bridge:install` / `bridge:uninstall`), `backup-storage.ts` (`npm run backup` — safe against a live server). |
| `docs/adr/` | Architecture decision records. Read 0001 before changing the platform's shape, and 0004 before touching the gate's headless defaults. |
| `docs/security.md` | Threat model: assets, trust boundaries, what the token does and does not buy. |
| `data/` | SQLite storages created by demos. Never committed; never open one from two processes. |

## Conventions

- **TypeScript, strict.** Files run directly via Node's `--experimental-strip-types` (Node 22.6+); no build step. Type declarations flow from the packages' `d.ts`.
- **Conventional commits.** `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`, `ci:` — subject in imperative mood, no period.
- **Pull requests.** The title uses the commit style above — a squash-merge makes it the commit. The description states: what changed and why; the gates run locally with a one-line result each (`npm run lint`, `npm run typecheck`, `npm test`, `npm run smoke` — CI runs the same four); a linked issue (`Closes #N`) when one exists; and, for bridge/server behavior changes, a short note on what was manually exercised. One concern per PR, small preferred. Harness-posture changes (protocol, gate defaults, platform shape) go through an ADR in `docs/adr/` first; the PR implements it. `.github/PULL_REQUEST_TEMPLATE.md` carries the checklist.
- **pi-durable rules that will burn you:**
  - One process writes a storage at a time. A viewer is read-only; a second writer corrupts.
  - Conversations store extension *names*. Keep names stable across releases or stored conversations lose their extensions.
  - Signal senders are never authenticated. Hosts must authenticate before `harness.signal()`.
  - `requestId` is the idempotency key: external entry points always pass a stable one; reruns must pass a fresh one when they want a new run.
  - pi-schema optionals are `opt(str())`, not `.optional()`.
- **Where a new custom tool or extension goes:** define it in the workspace that uses it (app or its own package under `packages/`), then pass it to `createAgentHarness({ extensions: [...] })`. Shared tools graduate into `agent-platform` only with an ADR.

## Commands

```bash
npm install        # bootstrap the workspace
npm run verify     # everything CI runs: lint + typecheck + tests
npm run lint       # eslint over the whole repo
npm run typecheck  # tsc --noEmit, per package
npm test           # unit tests (node:test): faux model, temp storages, nothing real
npm run backup     # safe storage backup, verified, even against a live server
```

Full verification first; single-file feedback while iterating:

```bash
npx eslint <file>                                      # lint one file
npx tsc --noEmit --module nodenext --target es2023 \
    --allowImportingTsExtensions --skipLibCheck <file> # type-check one file
```

Demos (no API key; scripted faux model):

```bash
npm run demo:crash && npm run demo:resume   # durability: kill mid-answer, resume from the retry
npm run demo:approve                        # approval gate: parked tool call, signal delivered
npm run demo:deny                           # approval gate: refused, tool blocked
```

The pi bridge (durable tooling served in every pi session by default):

```bash
# Installed as a symlink at ~/.pi/agent/extensions/durable-bridge.ts → it
# auto-loads in every pi run. The extension spawns the durable server as a
# child process; the server owns its SQLite storage (default
# ~/.pi/agent/data/durable-bridge.sqlite) — pi never opens the file itself.
# Configure with DURABLE_BRIDGE_SERVER, _STORAGE, _MODEL, _ARGS env vars.
# A model is required: DURABLE_BRIDGE_MODEL="provider/model-id" plus a
# DURABLE_BRIDGE_ARGS="--provider openai" (built-ins read OPENAI_API_KEY etc.)
# or "--models-config /path/models.json" for custom OpenAI-compatible
# endpoints (format: packages/agent-platform/src/models.ts). Keep endpoint
# config + its API key stable at ~/.config/durable-bridge/{models.json,api.key}
# and export the vars from the shell profile, so every session has a model.
# Add a new operation: extend the ops table in packages/agent-platform/src/server.ts
# and register a matching codemode sub-tool in apps/pi-durable-bridge/extension.ts.
```

This repo **is** the agent harness base: a pi package that carries the durable
bridge plus everything you add — extensions in `extensions/`, skills in
`skills/`, prompt templates in `prompts/`, themes in `themes/` — installed
everywhere through one source.

The pi bridge is distributed as a pi package (the root `package.json` is the
manifest). Two install modes — pick exactly one per machine, they must not
both be active:

The failure mode of breaking this rule is loud: with two sources
installed, every tool name collides and both packages' extensions fail to
load (remove the old source first: `pi remove <source>`), then install the
new one.

- **Package mode (GitHub):** `pi install git:github.com/amp-rh/agents.git`, update
  after pushes with `pi update --extensions`. pi clones, installs production
  deps, reconciles on update, and shows CHANGELOG.md entries when the version
  in package.json goes up. A tag or commit ref (`@v1`, `@<sha>`) pins.
  Proven on a pristine machine: a staged home with only npm-installed pi
  installs the package from GitHub and runs the whole durable workflow
  (submit, parked approval, decide, result) with `FAUX` and no credentials.
- **Dev mode (this checkout):** `npm run bridge:install` symlinks the
  extension; every local edit is live (reload with `/reload`). `npm run
  bridge:uninstall` before switching to package mode.

The durable conversation pins its model when first created. A changed
DURABLE_BRIDGE_MODEL on a later start does not re-model an existing
conversation — that is pi-durable's per-conversation agent, not a bug; use
the durable tool's `configure` operation to change it on a live storage.

The containerized acceptance test (a fresh, npm-installed pi agent installs
the bridge and uses the tools; `FAUX=1` needs no model credentials):

```bash
./container/test-pi-bridge.sh     # requires docker or podman
./container/rehearsal.sh          # same isolation, no container runtime needed
```

## Agent access

- **Platform:** macOS. **Node:** >= 22.6 required (native TS stripping, `node:sqlite`).
- **No credentials are needed** for anything in this repo; the demos use the faux provider. Real-model
  demos need `OPENAI_API_KEY` in the environment only.
- **Packaging:** npm workspaces; a change in `packages/agent-platform` is picked up by apps directly on
  `npm install` (source entry `.ts`, no build).
- **Scoring:** this repo is aligned to the [AgentReady](https://github.com/ambient-code/agentready)
  rubric (`ci.yml` runs `agentready assess` on CI). Check `docs/adr/0002` before adding new top-level
  structure that could regress the score.
