# AGENTS.md

Durable agent infrastructure monorepo: a shared, portable harness base
(`@your-org/agent-platform`) for `@earendil-works/pi-durable`, plus apps.

## Layout

| Path | Contents |
|---|---|
| `packages/agent-platform/` | The harness base. **Single entrypoint:** `createAgentHarness()`; builders (`defineTool`, `defineExtension`, `defineSignal`, `defineDoc`, `defineTask`, `hook`, `section`, `wrapTool`) are re-exported from `src/index.ts` — import from this package, not from pi-durable. `src/server.ts` is the durable server: the process that owns a storage and serves ops over stdio JSON. |
| `apps/example-chat/` | Demo app: chat, crash/resume, approvals gate end to end (scripted faux model, no API key). |
| `apps/pi-durable-bridge/` | The pi extension: one visible `durable` router tool over codemode sub-tools (`submit`, `result`, `approvals`, `decide`, `status`, `usage`), spawning the server as a child that owns the storage. |
| `container/` | The containerized acceptance test (`Dockerfile`, `test-pi-bridge.sh`) and its runtime-free rehearsal (`rehearsal.sh`). |
| `scripts/` | `install-pi-bridge.ts`, run as `npm run bridge:install` / `bridge:uninstall`. |
| `docs/adr/` | Architecture decision records. Read 0001 before changing the platform's shape. |
| `data/` | SQLite storages created by demos. Never committed; never open one from two processes. |

## Conventions

- **TypeScript, strict.** Files run directly via Node's `--experimental-strip-types` (Node 22.6+); no build step. Type declarations flow from the packages' `d.ts`.
- **Conventional commits.** `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`, `ci:` — subject in imperative mood, no period.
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
npm test           # fast unit tests (node:test), no model, no storage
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
# endpoints (format: packages/agent-platform/src/models.ts).
# Add a new operation: extend the ops table in packages/agent-platform/src/server.ts
# and register a matching codemode sub-tool in apps/pi-durable-bridge/extension.ts.
```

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
