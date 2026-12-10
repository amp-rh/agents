export { createAgentHarness, type AgentHarness, type AgentHarnessOptions } from "./harness.ts";
export { createDurableBridgeClient, type DurableBridgeClient, type DurableBridgeClientOptions, type DurableBridgeRequestOptions, type DurableBridgeUpdate } from "./client.ts";
export { resolveServerModels, type ResolvedServerModels, type ResolveServerModelsOptions } from "./models.ts";
export { createReportSink, describeReport, reportErrorText, type ReportListener } from "./report.ts";
export { createDurableServer, createReportBook, type DurableServer, type DurableServerOptions, type RecordedReport, type ReportBook } from "./server.ts";
export { settingsFromFile, type PlatformSettings, type SettingsSource } from "./settings.ts";
export { createApprovals, findApprovalRequests, type ApprovalRequest } from "./extensions/approvals.ts";
export { Approval, JobDone } from "./signals.ts";
export { entryText, agentDataDir, defaultBridgeStorage } from "./util.ts";

/**
 * Facade re-exports: import builders from this package only.
 *
 * New custom tools, extensions, signals, and documents are defined with the
 * same builders pi-durable provides, so a dependent project needs this one
 * entrypoint plus pi-durable for the types it names in signatures.
 */
export { createRegistry, defineDoc, defineExtension, defineSignal, defineTask, defineTool, hook, hookTask, section, wrapTool } from "@earendil-works/pi-durable";
export type { Extension } from "@earendil-works/pi-durable";
