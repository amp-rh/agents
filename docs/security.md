# Security notes and threat model

This document describes what the durable agent bridge protects, against
whom, and — just as important — what it deliberately does not protect
against. It pairs with ADR-0003 (portability) and ADR-0004 (the headless
gate posture).

## Assets

- **The storages** (`*.sqlite`): full conversation histories of the durable
  agent, including everything the agent ever read, wrote, or was told. Treat
  a storage as you would the repositories it worked on — often more
  sensitive, because it also holds the reasoning and the dead ends.
- **Model credentials**: `OPENAI_API_KEY` and equivalent built-in provider
  keys in the environment; custom-endpoint keys at
  `~/.config/durable-bridge/api.key` (created `chmod 600`), referenced by
  `apiKeyEnv` in `models.json`.
- **The durable server process**: it runs an agent with tools — bash
  included. Controlling the server is equivalent to executing code under
  your user.
- **Backups** (`<storage dir>/backups/`): same sensitivity as the storage.

## Trust boundaries

1. **pi ↔ durable server** (stdio NDJSON, the bridge protocol). The server is
   spawned as a child of the pi process (or any embedder via
   `createDurableBridgeClient`) and only its parent talks to it. There is no
   listening socket; the attack surface on this boundary is local processes
   that can spawn a server pointing at your storage.
2. **The durable agent ↔ its model provider** (outbound HTTPS). Everything in
   a conversation — repository contents included — is delivered to the
   configured endpoint. Choose endpoints you would hand your source to.
3. **Signal senders → `harness.signal()`** (pi-durable's rule): **signal
   senders are never authenticated.** Any code that can reach the signal
   channel can steer a running task. Hosts must authenticate the *sender*
   before forwarding. This applies to the bridge's approval `decide` path:
   it is gated by the server token and, interactively, by the permission
   gate's confirm on `durable_decide ... allow`.
4. **Same-user local processes.** See "Out of scope" below — this is the
   boundary the token does *not* buy you.

## Controls and why

| Control | What it stops | Notes |
|---|---|---|
| Per-spawn `--token` on every request line, checked before op dispatch | One pi/embedder session using a server it did not spawn: stale servers on a second storage, wrong-storage test runs, accidental cross-talk between sessions | Hygiene against accidents and confused tooling, not a hostile-local-process defense (the token lives in the parent's spawn args) |
| One writer per storage; the server owns its SQLite, pi never opens it | Storage corruption from concurrent writers | `npm run backup` copies via a read-only `VACUUM INTO` — a viewer, always safe alongside a live server |
| Server-side approval gate: destructive user-tool calls park and wait | Unreviewed destructive actions by the durable agent | Parked approvals are persistent state; `decide` can come from any later session — this is the durable safety net, and it does not need a UI at park time |
| Host permission gate (`extensions/gate.ts`, headless posture per ADR-0004) | Unseen destructive calls by pi itself | Interactive: confirm. Headless: fail-open by default, `PI_GATE=closed` to fail-closed, `PI_GATE=off` to disable |
| `api.key` file mode 600; keys referenced by env name, never inline in `models.json` | Casual leakage of credentials via config copies and dotfile syncs | Do not commit `models.json` keys; the file references an env/key file only |
| No secrets in the storage | Credential material in histories | Tools that read keys must be gated; nothing in this repo stores keys in a storage |

## Out of scope — explicitly

- **A hostile local user with your uid.** They can read the storage file, the
  key files, and the process table (the `--token` is visible in spawn args);
  no in-process token can change that. Local multi-user isolation must come
  from the OS (file modes someday default to XDG data + umask; verify yours).
- **The configured model provider.** The agent's output drives tool calls; a
  malicious or compromised endpoint has code-execution-equivalent influence
  through them. The mitigations are provider choice, the approval gate, and
  `PI_GATE=closed` for unattended work.
- **Prompt-level attacks** (a repository that steers the agent into its own
  `.git/hooks`, for example). The gate's `PROTECTED_WRITES` list exists for
  the paths most abused this way, but no list is complete; treat untrusted
  repositories as untrusted input.

## Hardening checklist

- `PI_GATE=closed` for every unattended, non-interactive deployment
  (cron, CI agents, container fleets).
- `chmod 600 ~/.config/durable-bridge/*` after any manual edit
  (`api.key` is created 600 automatically).
- Think before `DURABLE_BRIDGE_STORAGE=`: pointing a session at another
  session's live storage creates a second writer — the one corruption path
  the token cannot prevent.
- Back up before risky maintenance: `npm run backup` (safe against a live
  server, verified with `quick_check`).
- Keep `DURABLE_BRIDGE_ARGS` explicit about which endpoint a session uses;
  a conversation pins its model, but the storage it runs on is per-spawn.
