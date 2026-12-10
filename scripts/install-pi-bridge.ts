/**
 * Install (or remove) the durable bridge as a global pi extension, so every
 * `pi` run serves the durable tooling by default. Idempotent, no elevation,
 * safe to rerun after `git pull`.
 *
 *   npm run bridge:install                # link the extension into pi
 *   npm run bridge:uninstall              # remove it again
 *
 * Also usable by agents: the output states what was linked, what the server
 * needs, and every environment variable, so an installer can act on it.
 */
import { cpSync, existsSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const uninstall = process.argv.includes("--uninstall");
// scripts/.. = the repository root. (A previous version resolved one level too
// high; the containerized install test in container/ catches exactly this.)
const repoRoot = new URL("..", import.meta.url).pathname;

// pi's agent directory: global extensions auto-discover here. $PI_DIR lets
// tests and containers relocate pi entirely; pi itself honors PI_DIR.
const piDir = join(process.env.PI_DIR ?? join(homedir(), ".pi/agent"));
const extensionSource = resolve(repoRoot, "apps/pi-durable-bridge/extension.ts");
const serverEntry = resolve(repoRoot, "packages/agent-platform/src/server.ts");
const extensionTarget = join(piDir, "extensions/durable-bridge.ts");

if (uninstall) {
    if (!existsSync(extensionTarget)) {
        console.log("durable bridge is not installed (nothing to remove).");
    } else {
        const linked = (() => {
            try {
                return readlinkSync(extensionTarget) === extensionSource;
            } catch {
                return false;
            }
        })();
        rmSync(extensionTarget);
        console.log(`removed ${extensionTarget}${linked ? "" : " (it was not our symlink; removed anyway)"}`);
    }
    process.exit(0);
}

if (!existsSync(extensionSource)) {
    console.error(`extension source missing: ${extensionSource}`);
    process.exitCode = 1;
}
if (!existsSync(serverEntry)) {
    console.error(`durable server entry missing: ${serverEntry}`);
    process.exitCode = 1;
}
if (process.exitCode !== undefined) process.exit();

mkdirSync(join(piDir, "extensions"), { recursive: true });
rmSync(extensionTarget, { force: true }); // replace any previous install
let copied = false;
try {
    symlinkSync(extensionSource, extensionTarget, "file");
} catch {
    // Filesystems or privileges without symlinks: copy instead (rerun install after repo changes).
    cpSync(extensionSource, extensionTarget);
    copied = true;
}

const linked = !copied;
console.log(`installed: ${extensionTarget}`);
console.log(`  -> ${linked ? `${extensionSource} (symlinked: tracks the repo)` : "(copied; rerun the installer after repo changes)"}`);
console.log(`server:   ${serverEntry}`);
console.log(`pi dir:   ${piDir}${process.env.PI_DIR === undefined ? "" : " ($PI_DIR)"}`);
console.log(`
The durable tool loads in every pi session (hot-reload with /reload).
Environment the host may set:
  DURABLE_BRIDGE_SERVER   server path (default: this repo's src/server.ts)
  DURABLE_BRIDGE_STORAGE  SQLite file the server owns
                           (default: ~/.pi/agent/data/durable-bridge.sqlite)
  DURABLE_BRIDGE_MODEL    "provider/modelId" the durable agent runs with
  DURABLE_BRIDGE_ARGS     extra server flags, e.g. "--provider openai"
                           or "--models-config /path/models.json"
A model is required: set DURABLE_BRIDGE_MODEL, or pass --model/--models-config
through DURABLE_BRIDGE_ARGS. Providers read their standard env keys, e.g.
OPENAI_API_KEY; custom endpoints take a --models-config JSON (see
packages/agent-platform/src/models.ts) and their key env var.`);
