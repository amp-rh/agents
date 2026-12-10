# ADR-0002: AgentReady alignment

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

The repository should stay suited to AI-assisted development as it grows:
consistent layout, enforced gates, agent-legible instructions. Rather than
invent criteria, we adopt the [AgentReady](https://github.com/ambient-code/agentready)
rubric — an evidence-based scorer with tiered attributes (agent instruction
files, README structure, static typing, standard layout, lock files, test
execution, CI quality gates, single-file verification, conventional commits,
ADR documentation, and more).

## Decision

1. **Align to Tier 1/2 attributes now:**
   - `AGENTS.md` at the root (the agent instruction file), kept under 150
     lines, including single-file lint/type-check commands.
   - Root `README.md` with Installation / Quick Start / Testing / Development
     sections.
   - Strict TypeScript everywhere (`tsc --noEmit` per package) — the static
     typing attribute.
   - Lock file committed (`package-lock.json`).
   - `npm test` (node:test unit tests, no model, no storage) and
     `npm run verify` (lint + typecheck + test) as one-command verification.
   - ESLint (typescript-eslint, flat config) as the lint gate.
   - Conventional commits from the first commit onward.
   - `.github/workflows/ci.yml` running lint, typecheck, tests on push/PR;
     `security.yml` running `npm audit`.
2. **Score it in CI.** A workflow job runs `agentready assess` on the repo
   and publishes the markdown report as an artifact, so a PR that regresses
   an attribute is visible before merge.
3. **Keep documentation that an agent needs first-class.** Design decisions
   go to `docs/adr/`; conventions and commands live in `AGENTS.md`, not only
   in a human-oriented README.

## Consequences

- New top-level structure should be preceded by a check against the rubric
  (and, when in doubt, a local `agentready assess` run or the CI artifact).
- Lint and tests must stay fast (fast unit tests first; demos and durable
  integration scripts stay npm scripts, not part of `npm test`).
- The rubric tolerates language-appropriate equivalents: `eslint <file>` /
  `tsc --noEmit <file>` stand in for ruff/mypy this ecosystem.
