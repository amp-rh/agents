<!-- Title: conventional-commit subject style — type: imperative summary, no period
(feat / fix / docs / test / chore / refactor / ci); it becomes the squash-merge commit.
One concern per PR, small preferred. Harness-posture changes (protocol, gate
defaults, platform shape) belong in an ADR (docs/adr/) first. -->

## What and why

<!-- One paragraph is fine. -->

## Gates run locally

<!-- CI runs the same four; say what you saw rather than trusting CI blindly. -->

- `npm run lint`:
- `npm run typecheck`:
- `npm test`:
- `npm run smoke`:

## Issue

<!-- Closes #N, or "none" when there is no tracking issue. -->

Closes #

## Manual verification

<!-- For behavior changes in the bridge/server: what you actually exercised.
Delete this section for docs-only changes. -->
