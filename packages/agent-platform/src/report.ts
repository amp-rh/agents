/**
 * Central report sink: every faulted or interrupted task, extension error,
 * and storage failure reaches `onReport` exactly once, tagged by kind.
 * Feed `task_faulted` reports of one kind to your own breaker.
 */
import type { Report } from "@earendil-works/pi-durable";

export type ReportListener = (report: Report) => void;

/** One line naming what the report is about, without the error detail. */
export function describeReport(report: Report): string {
    const at = "task" in report && report.task !== undefined ? ` ${report.task.kind} (${report.task.id})` : "";
    switch (report.kind) {
        case "storage_failed":
            return "storage failed";
        case "task_faulted":
        case "task_interrupted":
            return `${report.kind}${at}: ${report.reason}`;
        case "migration_failed":
        case "task_outdated":
        case "task_error":
            return `${report.kind}${at}`;
        case "extension_error":
            return `extension_error${report.extension === undefined ? "" : ` in ${report.extension}`}${at}`;
        case "host_error":
            return `host_error in ${report.callback}${at}`;
        case "listener_error":
            return "listener_error";
    }
}

/** The reported error as a bounded, human-readable string. */
export function reportErrorText(error: unknown, bound = 600): string {
    const text =
        error instanceof Error
            ? error.message
            : typeof error === "string"
              ? error
              : (() => {
                    try {
                        return JSON.stringify(error) ?? "unknown";
                    } catch {
                        return "unknown";
                    }
                })();
    return text.slice(0, bound);
}

export function createReportSink(log: (line: string) => void): {
    onReport: ReportListener;
    reports: Report[];
} {
    const reports: Report[] = [];
    return {
        onReport(report) {
            reports.push(report);
            const error = reportErrorText(report.error);
            log(`[report] ${describeReport(report)}${error === "" ? "" : `: ${error}`}`);
        },
        reports,
    };
}
