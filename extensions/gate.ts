/**
 * The permission gate: confirm destructive tool calls with the human before
 * they run, the interactive counterpart of the durable agent's server-side
 * approval gate (they pair: the server parks its agent's risky calls; this
 * one guards pi's own calls — and the `durable_decide` operation that
 * answers the server's parked calls for you).
 *
 * What prompts (all lists are yours to edit; this is your harness):
 *   - bash commands matching RISKY_BASH (rm -rf, sudo, force-push, dd, ...)
 *   - write/edit touching PROTECTED_WRITES (.env, credentials, .git, ssh)
 *   - tools whose annotations declare destructiveHint (and not readOnlyHint)
 *   - durable_decide with allow, or the durable router carrying a decide-
 *     allow: an approval is being granted — see it first
 *
 * Headless (`--print`, ctx.hasUI false): defaults to FAIL-OPEN so scripts
 * and CI keep working; set PI_GATE=closed to fail-closed instead.
 * PI_GATE=off disables the gate entirely (as does `/gate off` for a session).
 *
 * Toggle with /gate (on | off | closed | status). Default: on.
 */

/** Bash fragments that always warrant a look. Edit freely. */
const RISKY_BASH: readonly RegExp[] = [
    /\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*[f]?|.*-rf|-[a-zA-Z]*f[a-zA-Z]*[rR])/,
    /\bsudo\b/,
    /git\s+(push\s+.*(--force(=[a-z]+)?\b)|\bforce-push\b)/,
    /git\s+(reset\s+--hard|clean\s+-[a-zA-Z]*[fd])/,
    /\b(chmod|chown)\b[^|;&]*\s-R\b/,
    /\bdd\b[^|;&]*\bof=/,
    /\bmkfs(\.\w+)?\b/,
    /npm\s+publish/,
    /\b(curl|wget)\b[^|;&]*[|;&][^;&]*\b(sh|bash|zsh)\b/,
    /:\(\)\{.*\};\s*:/,
    /\b(shutdown|reboot|halt)\b/,
];

/** Files a write should never touch without a good reason. Edit freely. */
const PROTECTED_WRITES: readonly RegExp[] = [
    /\.env(\.[^/]*)?$/i,
    /(^|\/)\.git\/(config|hooks)\//,
    /(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.|$)/,
    /\.pi\/agent\/(auth|settings)\.json$/,
    /(secret|credential|password|token)s?\.[a-z]+$/i,
];

interface ExtensionAPI {
    on(event: string, handler: (event: GateEvent, ctx: GateContext) => Promise<unknown>): unknown;
    registerCommand(name: string, command: { description: string; handler: (args: string, ctx: GateContext) => Promise<void> }): unknown;
    getAllTools(): { name: string; annotations?: Record<string, boolean | undefined> }[];
}

interface GateEvent {
    toolName: string;
    input: Record<string, unknown>;
}

interface GateContext {
    hasUI: boolean;
    ui: {
        confirm: (title: string, message: string) => Promise<boolean>;
        notify: (message: string, kind: string) => void;
    };
}

type Mode = "on" | "off" | "closed";

/** Tool annotations, as `pi.getAllTools()` reports them. */
export type ToolAnnotations = Record<string, boolean | undefined> | undefined;

/**
 * Why a call is risky, or undefined when it is not. Exported for tests.
 */
export function assessCall(toolName: string, input: Record<string, unknown>, annotations: ToolAnnotations): string | undefined {
    // The human-proxy moment: an approval is about to be granted to the
    // durable agent. Denials never need confirming.
    if (grantsDurableApproval(toolName, input)) return "durable approval: allow (granting an approval to the durable agent)";

    if (toolName === "bash") {
        const command = typeof input.command === "string" ? input.command : "";
        if (RISKY_BASH.some((pattern) => pattern.test(command))) {
            return `bash: ${command.split("\n")[0].slice(0, 120)}`;
        }
    }
    if (toolName === "write" || toolName === "edit") {
        const path = typeof input.path === "string" ? input.path : "";
        if (PROTECTED_WRITES.some((pattern) => pattern.test(path))) return `${toolName}: ${path}`;
    }
    if (annotations !== undefined && annotations.readOnlyHint !== true && annotations.destructiveHint === true) {
        return `${toolName}: declares destructiveHint`;
    }
    return undefined;
}

function grantsDurableApproval(toolName: string, input: Record<string, unknown>): boolean {
    if (toolName === "durable_decide") return input.allow === true;
    if (toolName === "durable") {
        const args = input.args;
        return input.operation === "decide" && typeof args === "object" && args !== null && (args as { allow?: unknown }).allow === true;
    }
    return false;
}

export default function (pi: ExtensionAPI) {
    const envMode = process.env.PI_GATE;
    let mode: Mode = envMode === "off" || envMode === "closed" ? envMode : "on";

    pi.on("tool_call", async (event, ctx) => {
        if (mode === "off") return;
        const annotations = pi.getAllTools().find((tool) => tool.name === event.toolName)?.annotations;
        const why = assessCall(event.toolName, event.input ?? {}, annotations);
        if (why === undefined) return;
        if (!ctx.hasUI) {
            // Headless: fail-open keeps scripts and CI usable; closed mode
            // makes unattended sessions refuse what they cannot ask about.
            if (mode === "closed") return { block: true, reason: `Gate (closed mode): ${why}` };
            return;
        }
        const allowed = await ctx.ui.confirm("Destructive call", `${why}\n\nAllow?`);
        if (!allowed) return { block: true, reason: `Gate: denied by user — ${why}` };
    });

    pi.registerCommand("gate", {
        description: "Permission gate: /gate on | off | closed | status",
        handler: async (args, ctx) => {
            const arg = args.trim().toLowerCase();
            if (arg === "on" || arg === "off" || arg === "closed") {
                mode = arg;
                ctx.ui.notify(`gate: ${mode}`, "info");
                return;
            }
            const headlessNote = ctx.hasUI ? "" : " (headless session: prompts are skipped)";
            const modeNote = mode === "closed" ? " — headless calls block instead of allowing" : "";
            ctx.ui.notify(`gate: ${mode}${modeNote}${headlessNote}`, "info");
        },
    });
}
