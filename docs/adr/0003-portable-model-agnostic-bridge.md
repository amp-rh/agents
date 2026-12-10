# ADR-0003: Portable, model-agnostic bridge with container acceptance

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

The bridge (ADR-0001 §3) must be reusable across systems, agents, and models:
installed by an agent that has never seen the repo, running on Linux/macOS
containers and hosts, and reaching whatever model the deployment has — a
built-in provider, a custom OpenAI-compatible gateway, or a scripted test
model. The original server wired only the OpenAI provider and a pi-specific
default storage path, which failed that bar.

## Decision

1. **Model access is layered in `resolveServerModels()` (src/models.ts):**
   built-in pi-ai providers by id or `all` (`--provider`; standard env-key
   auth), custom endpoints from a small documented JSON config
   (`--models-config`: baseUrl, api, apiKeyEnv, models[]), and the scripted
   `--faux` provider. Custom providers are built through pi-ai's public
   `createProvider()` with an env-key `ApiKeyAuth`; supported apis are
   openai-completions, openai-responses, anthropic-messages — the formats
   gateways actually speak. The conversation model is `--model provider/id`
   (ids may contain slashes); nothing is contacted until a run starts.
   pi-coding-agent's own models.json machinery is deliberately NOT reused:
   the server serves any client, not only pi.

2. **Platform defaults are conventional, not pi-shaped.** A standalone server
   defaults its storage to `<XDG_DATA_HOME | ~/.local/share | %APPDATA%>
   /durable-bridge/durable-bridge.sqlite`. The pi extension keeps its
   pi-scoped default (~/.pi/agent/data) and overrides it via spawn args.
   `$PI_DIR` relocates pi's home; symlinks fall back to copies where the
   filesystem requires it.

3. **Installation is one agent-runnable command.** `npm run bridge:install`
   links the extension into pi's global extensions (idempotent, prints every
   environment variable an installer needs), `bridge:uninstall` removes it.

4. **The acceptance test is containerized and two-phased:** copy the repo into
   a container image with npm-installed pi and a pristine home (container/
   Dockerfile), then phase 1 has a fresh pi agent run `npm ci` and
   `bridge:install`; phase 2 starts a second fresh session that drives
   `submit → approvals → decide → result` through the durable tool. Without a
   container runtime, container/rehearsal.sh stages the same isolation in a
   temp home and runs the identical phases.

## Consequences

- Model wiring is tested offline: catalog assertions cover built-ins, custom
  configs, default api/apiKeyEnv, and every malformed-config error.
- The rehearsal has already caught one shipped bug the unit tests could not
  (an install-path bug) — it stays part of the release checklist.
- New APIs beyond the three supported endpoint formats are additions to the
  `APIS` table in models.ts plus a test; nothing else changes.
- The durable extension closes the spawned server on `session_shutdown`
  (stdin hang-up is the graceful path; kill after a grace period), so
  one-shot pi runs (`--print`) exit cleanly after using the bridge.
