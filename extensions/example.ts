/**
 * A template for your own extensions: drop a `.ts` file in `extensions/` and
 * it loads in every pi session through this repo's package manifest
 * (`pi.extensions` includes `./extensions/*.ts`). Reload a live session with
 * `/reload`; machines running the git-installed package get it with
 * `pi update --extensions` after you push. Delete this file whenever your
 * first real extension lands.
 *
 * This one stays deliberately small but useful: a `harness_info` tool the
 * model can call to see which harness build it is running, and a `/base`
 * command for you. Copy the pattern, not the file.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";

// Structural type for pi's ExtensionAPI; pi provides the real one at runtime.
interface ExtensionAPI {
    registerTool(tool: Record<string, unknown>): unknown;
    registerCommand(name: string, command: { description: string; handler: (args: string, ctx: { ui: { notify: (message: string, kind: string) => void } }) => Promise<void> }): unknown;
}

export default function (pi: ExtensionAPI) {
    const root = new URL("..", import.meta.url).pathname;
    const version = readVersion();

    pi.registerTool({
        name: "harness_info",
        label: "Harness info",
        description:
            "Report which agent harness build this pi session runs on: the package root, its version from package.json, and the Node version. No arguments.",
        parameters: Type.Object({}),
        async execute() {
            return {
                content: [{ type: "text", text: JSON.stringify({ root, version, node: process.version }, null, 2) }],
            };
        },
    });

    pi.registerCommand("base", {
        description: "Show the agent harness base location",
        handler: async (_args, ctx) => {
            ctx.ui.notify(`harness base: ${root} (v${version})`, "info");
        },
    });

    function readVersion(): string {
        try {
            const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
            return pkg.version ?? "unknown";
        } catch {
            return "unknown"; // not inside the installed package? report what we can
        }
    }
}
