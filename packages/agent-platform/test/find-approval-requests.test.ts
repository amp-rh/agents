import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TaskGraph, TaskId, TaskGraphNode } from "@earendil-works/pi-durable";
import { findApprovalRequests } from "../src/index.ts";

function node(id: number, state: TaskGraphNode["state"]): TaskGraphNode {
    return {
        id: id as TaskId,
        kind: "pi.tool",
        conversationId: 1 as never,
        background: false,
        abortRequested: false,
        state,
        conversations: [],
    };
}

const graph: TaskGraph = {
    tasks: {
        "9": node(9, { status: "running", phase: "tools" }),
        // A tool call parked by the approval gate, waiting on the shared signal.
        "12": node(12, {
            status: "sleeping",
            phase: "wait",
            until: 1_000,
            signals: [{ signal: "platform.approval", key: "aaa" }],
        }),
        // A sleep on some other signal kind: not ours, not reported.
        "14": node(14, {
            status: "sleeping",
            phase: "wait",
            signals: [{ signal: "platform.job-done", key: "bbb" }],
        }),
        // A completed run: not sleeping, not reported.
        "15": node(15, { status: "completing", outcome: "completed" }),
        // A park with no deadline: until is reported as undefined.
        "16": node(16, {
            status: "sleeping",
            phase: "wait",
            signals: [{ signal: "platform.approval", key: "ccc" }],
        }),
    },
};

describe("findApprovalRequests", () => {
    it("finds only approvals for the shared signal, with their keys and deadlines", () => {
        const requests = findApprovalRequests(graph);
        assert.equal(requests.length, 2);
        assert.deepEqual(requests[0], { taskId: 12 as TaskId, key: "aaa", until: 1_000 });
        assert.deepEqual(requests[1], { taskId: 16 as TaskId, key: "ccc", until: undefined });
    });

    it("reports nothing for an empty graph", () => {
        assert.deepEqual(findApprovalRequests({ tasks: {} }), []);
    });
});
