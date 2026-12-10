/**
 * The reports op: fault reports a harness emits (faulted tasks, extension and
 * host errors) reach the server's in-memory book through `onReport` and are
 * served newest-first, with `clear` for poll hygiene. In-process, driving the
 * server's own `handle()`: the fault here is a host callback (the `models`
 * builder) that throws — the same path a real host fault takes.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Report } from "@earendil-works/pi-durable";
import { createReportBook, describeReport, reportErrorText } from "../src/index.ts";
import { createAgentHarness } from "../src/harness.ts";
import { createDurableServer } from "../src/server.ts";

interface Line {
    id: number;
    ok: boolean;
    result?: unknown;
    error?: string;
}

const dir = mkdtempSync(join(tmpdir(), "reports-op-test-"));

async function bootFaultingServer(file: string) {
    // A `models` host callback that throws: faults the generation task for real.
    const book = createReportBook();
    const { harness } = await createAgentHarness({
        file,
        models: (() => {
            throw new Error("models host callback exploded");
        }) as unknown as never,
        attribution: { name: "reports-op-test", url: "https://example.com" },
        onReport: book.onReport,
    });
    const server = await createDurableServer(harness, { model: "faux/faux-1", reportBook: book });
    const request = async (id: number, op: string, args: object = {}) => {
        const lines: string[] = [];
        await server.handle(JSON.stringify({ id, op, args }), (line) => lines.push(line));
        return lines.length === 1 ? (JSON.parse(lines[0]) as Line) : { id, ok: false, error: `unexpected lines: ${lines.join(" | ")}` };
    };
    return { harness, request };
}

describe("the reports op", () => {
    it("serves the reports the harness emitted, newest first", async () => {
        const { harness, request } = await bootFaultingServer(join(dir, "faulted.sqlite"));

        // The run faults: the models host callback throws inside the generation task.
        const submitted = await request(1, "submit", { requestId: "reports:1", content: "go", wait: true });
        assert.ok(submitted.ok, submitted.error);
        assert.equal((submitted.result as { status: string }).status, "faulted");

        const reports = await request(2, "reports");
        assert.ok(reports.ok, reports.error);
        // The fault verdict lands shortly after the submission settles (and the task may
        // restart a few times first): poll until the report stream has delivered.
        let first = reports.result as { reports: { kind: string; summary: string; error: string; task?: object }[]; total: number; cleared: boolean };
        for (let attempt = 0; attempt < 50 && first.total === 0; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            const again = await request(2, "reports");
            assert.ok(again.ok, again.error);
            first = again.result as typeof first;
        }
        const status0 = (await request(3, "status")).result as { tasks: unknown[]; faults: number };
        assert.equal(status0.faults >= 1, true, `status did not carry the fault count: ${JSON.stringify(status0)}`);
        assert.ok(first.total >= 1, `expected at least one fault, got ${JSON.stringify(first)}`);
        assert.equal(status0.faults, first.total);
        assert.equal(first.reports[0].kind, "task_faulted");
        assert.match(first.reports[0].summary, /pi\.generation \(\d+\): threw/);
        assert.equal(first.reports[0].error, "models host callback exploded");
        assert.ok(first.reports[0].task !== undefined, "the task's identity is included");
        assert.equal(first.cleared, false);

        // The clear semantics themselves are covered deterministically in the book unit
        // tests below: against a live retrying task, asserting emptiness is a race.

        await harness.close((await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT);
    });

    it("reports an empty book when the server carries none", async () => {
        const { harness, request } = await bootFaultingServer(join(dir, "idle.sqlite"));
        const before = await request(1, "status");
        assert.equal((before.result as { faults: number }).faults, 0);
        const reports = await request(2, "reports");
        assert.deepEqual((reports.result as { reports: unknown[]; total: number }).reports, []);
        await harness.close((await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT);
    });
});

describe("report formatting", () => {
    const asReport = (info: object) => info as unknown as Report;
    const wrongModel = { provider: "faux", modelId: 5 };

    it("names every report kind with its subject", () => {
        const task = { id: 7, kind: "pi.generation", conversationId: 1 };
        const cases: [Report, RegExp][] = [
            [asReport({ kind: "storage_failed", error: wrongModel }), /^storage failed$/],
            [asReport({ kind: "task_faulted", task, reason: "threw", error: new Error("x") }), /task_faulted pi\.generation \(7\): threw$/],
            [asReport({ kind: "task_interrupted", task, reason: "restart_limit", restarts: 3, error: wrongModel }), /task_interrupted pi\.generation \(7\): restart_limit$/],
            [asReport({ kind: "migration_failed", task, error: wrongModel }), /migration_failed pi\.generation \(7\)$/],
            [asReport({ kind: "task_outdated", task, reason: "missing_task", error: wrongModel }), /task_outdated pi\.generation \(7\)$/],
            [asReport({ kind: "task_error", task, error: wrongModel }), /task_error pi\.generation \(7\)$/],
            [asReport({ kind: "extension_error", extension: "approvals", task, error: wrongModel }), /extension_error in approvals pi\.generation \(7\)$/],
            [asReport({ kind: "host_error", callback: "models", error: wrongModel }), /host_error in models$/],
            [asReport({ kind: "listener_error", error: wrongModel }), /^listener_error$/],
        ];
        for (const [report, shape] of cases) assert.match(describeReport(report), shape);
    });

    it("renders error text and bounds it", () => {
        assert.equal(reportErrorText(new Error("boom")), "boom");
        assert.equal(reportErrorText("plain"), "plain");
        assert.match(reportErrorText({ nested: true }), /nested/);
        assert.equal(reportErrorText(undefined), "unknown");
        assert.equal(reportErrorText(`x`.repeat(2000), 10), "xxxxxxxxxx");
    });

    it("records, bounds, and clears reports", () => {
        const book = createReportBook({ limit: 3 });
        const report = (id: number) =>
            ({ kind: "task_error", task: { id, kind: "pi.generation", conversationId: 1 }, error: new Error("x") }) as unknown as Report;
        book.onReport(report(1));
        book.onReport(report(2));
        book.onReport(report(3));
        book.onReport(report(4)); // over the limit: the oldest drops
        const listed = book.list();
        assert.equal(listed.length, 3);
        assert.deepEqual(
            listed.map((entry) => (entry.report as { task?: { id: number } }).task?.id),
            [2, 3, 4],
        );
        assert.ok(listed[0].at <= listed[1].at, "timestamps are monotone");
        assert.equal(book.total(), 4); // the total survives the bound and the clear
        book.clear();
        assert.deepEqual(book.list(), []);
        assert.equal(book.total(), 4);
        book.onReport(report(5)); // still records after a clear
        assert.equal(book.list().length, 1);
        assert.equal(book.total(), 5);
    });
});

after(() => {
    rmSync(dir, { recursive: true, force: true });
});
