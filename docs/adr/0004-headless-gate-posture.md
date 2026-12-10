# ADR-0004: Fail-open headless permission gate

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

The permission gate (`extensions/gate.ts`) guards pi's own destructive calls —
risky bash, protected writes, destructive-annotated tools, and approval
grants (`durable_decide` with `allow: true`) — by asking the human. That
works interactively: a confirm dialog suspends the call until answered.

Headless runs (`--print`, CI, container acceptance tests, cron'd agents) have
no UI. A prompt that cannot be rendered has exactly two possible outcomes:
block the call, or allow it. There is no in-between, and no way to ask.

- **Fail-closed by default** would make every unattended gated call fail.
  Scripts and CI would need `PI_GATE=off` everywhere — which *disables the
  gate's assessment entirely*, even as a log line — or stop working. The
  safest-looking default would therefore push users to turn the gate off,
  which is worse than a gate that stays on and fails open.
- **Fail-open by default** keeps scripts and CI working with the gate still
  loaded and assessing, but an unattended session can execute a destructive
  call nobody saw.

## Decision

1. **Interactive sessions (`ctx.hasUI`): always confirm.** The gate is on by
   default; gated calls show the reason and block until answered.
2. **Headless sessions: fail-open by default.** Mode `on` (default) lets a
   gated call through, silent in effect but still assessed — the gate remains
   one command away from strictness for the whole run.
3. **`PI_GATE=closed` opts into fail-closed** for risk-sensitive unattended
   contexts: unattended sessions *refuse what they cannot ask about*, with
   the gate's reason in the block message. This is the mode to set for
   production cron jobs, fleet agents, and any run whose repository or
   environment you would not hand to an unattended session interactively.
4. **`PI_GATE=off` (or `/gate off`) disables the gate entirely** — for
   trusted, scripted flows that must not be touched (e.g. the container
   acceptance rehearsal).

`/gate on | off | closed | status` switches the mode live; the env var sets
the starting mode per process. `PI_GATE=closed` is honored in interactive
sessions too — it makes the gate treat *every* gated call as refused without
asking, a lockdown mode.

## Rationale

The asymmetry that justifies fail-open: **this gate guards pi's own calls,
and the consequential agent work is guarded elsewhere, durably.** The durable
agent's server-side approval gate parks its agent's destructive tool calls
as *persistent state* — a parked approval does not vanish with the session,
it waits for a `decide`, which can come from any later session, including an
interactive one. An approval that headless automation must not grant is
already safe: the headless gate also guards `durable_decide ... allow`, and
in interactive sessions that grant gets its own confirm.

So the worst case headless-fail-open enables — an unattended pi session runs
a risky but non-approved-gated command — is exactly the risk profile of
running *any* agent unattended. The gate's job is to make the human-present
case safe; `closed` makes the human-absent case conservative; and the
server-side park-and-decide flow carries the durable safety that no
host-side dialog can provide once nobody is watching.

## Consequences

- CI and scripts work with the gate on by default; no per-script opt-outs
  needed to keep them green.
- Deployment runbooks for unattended agents must set `PI_GATE=closed`
  explicitly (see docs/security.md); forgetting to means fail-open behavior,
  visible via `/gate status` in interactive runs.
- The default is honest about what it is: a usability default, not a security
  boundary. The security boundary for unattended risk is `closed` mode plus
  the durable approval gate — this ADR exists so nobody has to rediscover
  that tradeoff from a surprise in the logs.
