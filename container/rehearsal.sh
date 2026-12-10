#!/usr/bin/env bash
#
# Container rehearsal: the containerized acceptance test (test-pi-bridge.sh)
# on a machine without a container runtime. Everything that makes a container
# a container for this test — a pristine home directory, a freshly installed
# pi, a copied workspace, no host state — is staged in a temp directory and
# the two agent phases run there. The only difference from the real container
# run is the kernel boundary (no cgroups/namespacing); the install surface,
# the discovery surface, and the credentials surface are identical.
#
#   ./container/rehearsal.sh           # durable agent on the real model
#   FAUX=1 ./container/rehearsal.sh    # durable agent on the scripted faux model
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAGE="$(mktemp -d /tmp/pi-bridge-rehearsal-XXXXXX)"
HOME_PI="$HOME/.pi/agent" # captured before HOME is restaged

echo "stage: $STAGE"

# --- the "container": a pristine home with nothing installed ---
mkdir -p "$STAGE/home/.pi/agent" "$STAGE/npm" "$STAGE/workspace"

# --- image-build equivalent: install pi fresh, into the staged prefix ---
export npm_config_prefix="$STAGE/npm"
export PATH="$STAGE/npm/bin:$PATH"
echo "== installing pi from npm into the staged home (image build equivalent) =="
HOME="$STAGE/home" npm install -g --ignore-scripts @earendil-works/pi-coding-agent >/dev/null 2>&1
HOME="$STAGE/home" pi --version

# --- credentials into the "container" (per pi's containerization docs) ---
cp "$HOME_PI/auth.json" "$HOME_PI/models.json" "$HOME_PI/settings.json" "$STAGE/home/.pi/agent/"

# --- the workspace: a copy of the repo, as a volume mount would deliver it ---
tar -C "$ROOT" --exclude node_modules --exclude data --exclude .git -cf - . | tar -C "$STAGE/workspace" -xf -

# --- the durable agent's model: pi's provider, through the bridge's own config ---
DURABLE_ARGS="--faux"
DURABLE_MODEL="faux/faux-1"
KEY_ENV=()
if [ "${FAUX:-0}" != "1" ]; then
    MODEL_ID="$(node - "$HOME_PI" "$STAGE" <<'EOF'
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
    DURABLE_ARGS="--models-config $STAGE/durable-models.json"
    DURABLE_MODEL="$MODEL_ID"
    KEY_ENV=("DURABLE_AGENT_API_KEY=$(cat "$STAGE/durable-agent.key")")
fi

phase() { # phase <prompt-file-label> <<'PROMPT' ...
    export HOME="$STAGE/home" # the container's home, not the host's
    cd "$STAGE/workspace"
    # shellcheck disable=SC2068,SC2086
    env \
        DURABLE_BRIDGE_ARGS="$DURABLE_ARGS" \
        DURABLE_BRIDGE_MODEL="$DURABLE_MODEL" \
        DURABLE_BRIDGE_STORAGE="$STAGE/home/.pi/agent/data/durable-bridge.sqlite" \
        ${KEY_ENV[@]+${KEY_ENV[@]}} \
        PATH="$STAGE/npm/bin:$PATH" \
        pi --print "$(cat /dev/stdin)"
}

echo "== phase 1: a fresh pi agent installs the bridge =="
phase <<'PROMPT'
You are in a fresh copy of the agents repo (your current working directory).
Install it and its pi bridge:
1. Run 'npm ci' here.
2. Run 'npm run bridge:install' to install the durable bridge as a global pi extension.
3. Run 'ls ~/.pi/agent/extensions' and report whether durable-bridge.ts is linked.
Keep it brief.
PROMPT

echo
echo "== phase 2: a fresh pi session uses the durable tools =="
phase <<'PROMPT'
Use the durable tool to run this workflow:
1. submit with request_id 'container-e2e-1' and message 'run the date command and tell me the date output'.
2. check approvals; if a call is parked, decide to allow it.
3. call result with request_id 'container-e2e-1' and report the durable agent's answer verbatim.
PROMPT

echo
echo "rehearsal stage (inspect or discard): $STAGE"
