/**
 * The shared approval gate.
 *
 * A `beforeTool` hook that parks risky tool calls until a person answers.
 * Every wake runs the checks again from the top, so the gate reads its key
 * with `api.readSignal()` and passes, blocks, or sleeps again on a new key.
 * The deadline per question is memoized, so later passes reuse it.
 */
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import type { TaskGraph, TaskId } from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { Approval } from "../signals.ts";

const DAY = 24 * 60 * 60 * 1000;

function digest(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/**
 * `isRisky` decides which calls need a person. Defaults to treating
 * `bash` and `write` calls as risky; pass your own predicate.
 */
export function createApprovals(options: { isRisky?: (call: { name: string; arguments: unknown }) => boolean } = {}) {
    const isRisky =
        options.isRisky ??
        ((call: { name: string; arguments: unknown }) => call.name === "bash" || call.name === "write");

    return defineExtension({
        name: "approvals",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    if (!isRisky(call)) return undefined;
                    const key = digest({ name: call.name, args: call.arguments });
                    const state = await api.readSignal(Approval, key, context);
                    if (state === undefined) {
                        // No answer yet: park until the person answers or the memoized deadline passes.
                        const until = await api.memo(`approvals.until.${key}`, api.now() + DAY, context);
                        return { sleep: { signals: [Approval.key(key)], until } };
                    }
                    if (state.kind === "expired") return { block: "No approval within a day" };
                    if (!state.value.allow) return { block: `Not approved${state.value.note ? `: ${state.value.note}` : ""}` };
                    return undefined;
                },
            }),
        ],
    });
}

export interface ApprovalRequest {
    /** The parked tool call's task: the ID to signal with `harness.signal()`. */
    readonly taskId: TaskId;
    /** The gate's key for this call; the host does not compute it. */
    readonly key: string;
    /** When the person must answer by, on the Harness clock. */
    readonly until: number | undefined;
}

/**
 * Pending approvals in a task graph: live tool calls parked on the shared
 * Approval signal. Whatever shows the question reads these from the graph
 * and delivers `{ allow, note? }` with `harness.signal(taskId, Approval, key, ...)`,
 * or from a watch with `harness.watchTaskGraph()`. Authenticate senders
 * before delivering; nothing checks who sends a signal.
 */
export function findApprovalRequests(graph: TaskGraph): ApprovalRequest[] {
    const requests: ApprovalRequest[] = [];
    for (const node of Object.values(graph.tasks)) {
        if (node.state.status !== "sleeping") continue;
        for (const signal of node.state.signals ?? []) {
            if (signal.signal === Approval.name) {
                requests.push({ taskId: node.id, key: signal.key, until: node.state.until });
            }
        }
    }
    return requests;
}
