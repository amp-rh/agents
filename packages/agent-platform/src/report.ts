/**
 * Central report sink: every faulted or interrupted task, extension error,
 * and storage failure reaches `onReport` exactly once, tagged by kind.
 * Feed `task_faulted` reports of one kind to your own breaker.
 */
import type { Report } from "@earendil-works/pi-durable";

export type ReportListener = (report: Report) => void;

export function createReportSink(log: (line: string) => void): {
    onReport: ReportListener;
    reports: Report[];
} {
    const reports: Report[] = [];
    return {
        onReport(report) {
            reports.push(report);
            switch (report.kind) {
                case "storage_failed":
                    log(`[report] storage failed: ${report.error}`);
                    break;
                case "task_faulted":
                case "task_interrupted":
                    log(`[report] ${report.kind} ${report.task.kind} (${report.task.id}): ${report.reason ?? "unknown"}`);
                    break;
                case "extension_error":
                case "host_error":
                case "listener_error":
                case "migration_failed":
                case "task_outdated":
                case "task_error":
                    log(`[report] ${report.kind}: ${JSON.stringify(report).slice(0, 300)}`);
                    break;
            }
        },
        reports,
    };
}
