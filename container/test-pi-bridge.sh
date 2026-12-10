#!/usr/bin/env bash
#
# The containerized acceptance test: a fresh pi agent in a container installs
# the durable bridge; a second fresh session uses the tools it provides.
#
# Requires docker or podman (set DOCKER=/path to choose). Self-contained:
#   - the repository is copied into the image (no host repo mount)
#   - pi credentials (auth.json, models.json, settings.json) go into the
#     container home, the way pi's containerization docs prescribe; the
#     durable agent then reaches pi's model through the bridge's own
#     custom-endpoint config (--models-config), proving the platform- and
#     model-agnostic path end to end
#   - FAUX=1 runs the durable agent on the scripted faux provider instead,
#     so no model credentials are needed at all
#
# Usage:
#   ./container/test-pi-bridge.sh
#   FAUX=1 ./container/test-pi-bridge.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME="${DOCKER:-$(command -v docker || command -v podman || true)}"
[ -n "$RUNTIME" ] || { echo "no docker or podman found (or set DOCKER=/path)" >&2; exit 1; }

WORK="$(mktemp -d /tmp/pi-bridge-container-XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

# --- image build: the repository, minus local state ---
mkdir -p "$WORK/build" "$WORK/home"
tar -C "$ROOT" --exclude node_modules --exclude data --exclude .git -cf - . | tar -C "$WORK/build" -xf -

# --- credentials: pi's provider config, retold as the durable agent's model ---
DURABLE_ARGS="--faux"
DURABLE_MODEL="faux/faux-1"
KEY_ENV=()
if [ "${FAUX:-0}" != "1" ]; then
    MODEL_ID="$(node - "$HOME/.pi/agent" "$WORK" <<'EOF'
const fs = require("fs");
const [piDir, out] = process.argv.slice(2);
const models = JSON.parse(fs.readFileSync(`${piDir}/models.json`, "utf8"));
const auth = JSON.parse(fs.readFileSync(`${piDir}/auth.json`, "utf8"));
const settings = JSON.parse(fs.readFileSync(`${piDir}/settings.json`, "utf8"));
const providerId = settings.defaultProvider;
const modelId = settings.defaultModel;
fs.writeFileSync(`${out}/durable-models.json`, JSON.stringify({
    providers: {
        [providerId]: {
            baseUrl: models.providers[providerId].baseUrl,
            api: "openai-completions",
            apiKeyEnv: "DURABLE_AGENT_API_KEY",
            models: [{ id: modelId, reasoning: true, contextWindow: 1048576, maxTokens: 131072 }],
        },
    },
}));
fs.writeFileSync(`${out}/durable-agent.key`, auth[providerId].key);
process.stdout.write(`${providerId}/${modelId}`);
EOF
)"
    DURABLE_ARGS="--models-config /workspace/durable-models.json"
    DURABLE_MODEL="$MODEL_ID"
    KEY_ENV=(-e "DURABLE_AGENT_API_KEY=$(cat "$WORK/durable-agent.key")")
    cp "$WORK/durable-models.json" "$WORK/build/durable-models.json" # ships with the workspace copy
fi

echo "== building the pi container image (pi from npm, demoted to silence) =="
"$RUNTIME" build -t pi-bridge-test "$WORK/build" -f "$WORK/build/container/Dockerfile" >/dev/null

CREDS=(--rm -v "$WORK/home:/root/.pi/agent")

echo "== phase 1: a fresh pi agent installs the bridge =="
# shellcheck disable=SC2068,SC2086
"$RUNTIME" run "${CREDS[@]}" \
    pi-bridge-test --print "You are in a fresh copy of the agents repo at /workspace. Install it and its pi bridge:
1. Run 'npm ci' in /workspace.
2. Run 'npm run bridge:install' to install the durable bridge as a global pi extension.
3. Run 'ls /root/.pi/agent/extensions' and report whether durable-bridge.ts is linked.
Keep it brief."

echo "== phase 2: a fresh pi session uses the durable tools =="
# shellcheck disable=SC2068,SC2086
"$RUNTIME" run "${CREDS[@]}" "${KEY_ENV[@]}" \
    -e "DURABLE_BRIDGE_ARGS=$DURABLE_ARGS" \
    -e "DURABLE_BRIDGE_MODEL=$DURABLE_MODEL" \
    pi-bridge-test --print "Use the durable tool to run this workflow:
1. submit with request_id 'container-e2e-1' and message 'run the date command'.
2. check approvals; if a call is parked, decide to allow it.
3. call result with request_id 'container-e2e-1' and report the durable agent's answer verbatim."
