/**
 * Live run policy shared by every conversation.
 *
 * Settings are read at every use and never stored, so getters backed by a
 * settings file (or any other source your host owns) make them live: change
 * the file, and the next request, task, or tool call uses the new values
 * without reopening the Harness.
 */
export interface PlatformSettings {
    /** `followUpMode: "all"` places every queued item at once instead of one per turn. */
    followUpMode: "one-at-a-time" | "all";
    /** `steeringMode: "all"` places every queued steer at once instead of one per turn. */
    steeringMode: "one-at-a-time" | "all";
    /** Retries for model requests (crash loops end at `restartLimit` regardless). */
    retryMaxRetries: number;
    /** Automatic compaction thresholds; manual `compact()` always works. */
    compactionReserveTokens: number;
    compactionKeepRecentTokens: number;
    compactionBackgroundTokens: number;
    /** How often streamed answers and tool output are committed. */
    progressPersistWithinMs: number;
}

const defaults: PlatformSettings = {
    followUpMode: "one-at-a-time",
    steeringMode: "one-at-a-time",
    retryMaxRetries: 3,
    compactionReserveTokens: 16_384,
    compactionKeepRecentTokens: 20_000,
    compactionBackgroundTokens: 32_768,
    progressPersistWithinMs: 1_000,
};

export type SettingsSource = Partial<PlatformSettings>;

/**
 * Reads settings from a JSON file each time the Harness reads them.
 * The file may be missing; defaults apply for absent fields.
 */
export function settingsFromFile(read: () => SettingsSource): PlatformSettings {
    const live = () => {
        try {
            return read() satisfies SettingsSource;
        } catch {
            return {};
        }
    };
    return {
        get followUpMode() {
            return live().followUpMode ?? defaults.followUpMode;
        },
        get steeringMode() {
            return live().steeringMode ?? defaults.steeringMode;
        },
        get retryMaxRetries() {
            return live().retryMaxRetries ?? defaults.retryMaxRetries;
        },
        get compactionReserveTokens() {
            return live().compactionReserveTokens ?? defaults.compactionReserveTokens;
        },
        get compactionKeepRecentTokens() {
            return live().compactionKeepRecentTokens ?? defaults.compactionKeepRecentTokens;
        },
        get compactionBackgroundTokens() {
            return live().compactionBackgroundTokens ?? defaults.compactionBackgroundTokens;
        },
        get progressPersistWithinMs() {
            return live().progressPersistWithinMs ?? defaults.progressPersistWithinMs;
        },
    };
}
