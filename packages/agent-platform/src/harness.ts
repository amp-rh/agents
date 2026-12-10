/**
 * The one place every project opens a Harness.
 *
 * Owns what is shared: storage, the registry (with your extensions
 * installed), provider identity, the execution environment, live settings,
 * and the central report sink. Projects call `createAgentHarness()` and
 * get a resumed Harness; nothing else repeats the boilerplate.
 *
 * Nothing in the registry is stored: conversations store extension names.
 * Keep the names below stable across projects and releases.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import type { Models } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import type { Extension, HarnessOptions, Report, SessionEnd } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createReportSink, type ReportListener } from "./report.ts";
import { settingsFromFile, type PlatformSettings, type SettingsSource } from "./settings.ts";
import { createApprovals } from "./extensions/approvals.ts";

export interface AgentHarnessOptions {
    /** SQLite database file; one process writes it at a time. */
    file: string;
    /** How your app is named in attribution headers sent to providers. */
    attribution?: { name: string; url: string } | null;
    /** Read live when the Harness reads settings; defaults apply for absent fields. */
    readSettings?: () => SettingsSource;
    /** Your own model access; absent: a `Models` with the OpenAI provider (reads `OPENAI_API_KEY`). */
    models?: Models | (() => Models);
    /** Extra extensions installed after the shared ones; same-name tools win in install order. */
    extensions?: Extension[];
    /** Install the shared approval gate when set: risky calls park on the Approval signal until answered. */
    approvals?: { isRisky?: (call: { name: string; arguments: unknown }) => boolean };
    /** Receives every fault report exactly once. */
    onReport?: ReportListener;
}

export interface AgentHarness {
    harness: Harness;
    /** Resolves once the Harness closes, by `close()` or after a storage error. */
    closed: Promise<SessionEnd>;
    reports: Report[];
    settings: PlatformSettings;
}

export async function createAgentHarness(
    options: AgentHarnessOptions,
    context: Context = BACKGROUND_CONTEXT,
): Promise<AgentHarness> {
    const settings = settingsFromFile(options.readSettings ?? (() => ({})));
    const sink = createReportSink((line) => console.error(line));

    const registry = createRegistry();
    registry.install(CodingTools);
    if (options.approvals !== undefined) registry.install(createApprovals(options.approvals));
    for (const extension of options.extensions ?? []) registry.install(extension);

    const models: Models | (() => Models) = options.models ?? (() => {
        const models = createModels();
        models.setProvider(openaiProvider());
        return models;
    });

    const harnessOptions: HarnessOptions = {
        models,
        registry,
        identity: options.attribution === undefined ? undefined : { attribution: options.attribution },
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
        settings: {
            get followUpMode() {
                return settings.followUpMode;
            },
            get steeringMode() {
                return settings.steeringMode;
            },
            retry: { maxRetries: settings.retryMaxRetries },
            compaction: {
                reserveTokens: settings.compactionReserveTokens,
                keepRecentTokens: settings.compactionKeepRecentTokens,
                backgroundTokens: settings.compactionBackgroundTokens,
            },
            progress: { persistWithinMs: settings.progressPersistWithinMs },
        },
        onReport: (report) => {
            sink.onReport(report);
            options.onReport?.(report);
        },
    };

    const storage = await openNodeSqliteStorage(options.file);
    const harness = await Harness.open(storage, harnessOptions, context);

    // Work interrupted by a crash or an earlier close stays pending;
    // resume() starts the task scheduler and continues any unfinished run.
    harness.resume();

    return { harness, closed: harness.closed, reports: sink.reports, settings };
}
