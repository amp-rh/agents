/**
 * Back up a durable agent storage — safely, even while the durable server
 * has it open and is writing to it.
 *
 *   npm run backup -- [storage] [--out DIR] [--keep N]
 *
 * Why not `cp`: a plain copy of a live SQLite database captures a torn state
 * (the rollback journal / WAL may be mid-write), and opening a second writer
 * is forbidden outright — one process writes a storage at a time. Instead the
 * source is opened read-only (a viewer) and `VACUUM INTO ?` performs the
 * copy inside one read transaction: SQLite snapshots the database as of a
 * single committed state, concurrent writers cooperate through the normal
 * locking/WAL protocol, and the result is a defragmented, journal-free file
 * (a `-wal` is folded in). The copy is then verified with PRAGMA quick_check.
 *
 * Tries in out dir (default: `<storage dir>/backups`/<name>-backup-<timestamp>.sqlite,
 * never overwriting an existing file) and prunes older backups of the same
 * storage beyond `--keep N` (default 10).
 */
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface BackupResult {
    /** Absolute path of the copy that was written. */
    dest: string;
    /** Size of the copy in bytes. */
    bytes: number;
    /** Result of PRAGMA quick_check on the copy ("ok" when healthy). */
    check: string;
    /** Backups pruned to honor `--keep` (absolute paths, oldest first). */
    pruned: string[];
}

export interface BackupOptions {
    /** Path to the storage to back up. */
    storage: string;
    /** Directory for the backup file. Default: `<storage dir>/backups`. */
    outDir?: string;
    /** Keep at most this many backups of this storage (default 10, 0 = no pruning). */
    keep?: number;
}

function defaultStorage(): string {
    const fromEnv = process.env.DURABLE_BRIDGE_STORAGE;
    if (fromEnv) return expand(fromEnv);
    return join(homedir(), ".pi", "agent", "data", "durable-bridge.sqlite");
}

function expand(path: string): string {
    if (path === "~") return homedir();
    if (path.startsWith("~/")) return join(homedir(), path.slice(2));
    return path;
}

function timestamp(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return (
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    );
}

/**
 * Copy a SQLite storage safely, verify the copy, prune old backups.
 * Throws on any failure; never writes to the source.
 */
export function backupStorage(options: BackupOptions): BackupResult {
    const storage = resolve(expand(options.storage));
    statSync(storage); // throws if the storage does not exist
    const outDir = resolve(expand(options.outDir ?? join(dirname(storage), "backups")));
    mkdirSync(outDir, { recursive: true });

    const prefix = `${basename(storage).replace(/\.sqlite$/, "")}-backup`;
    const dest = join(outDir, `${prefix}-${timestamp()}.sqlite`);
    if (statSync(dest, { throwIfNoEntry: false })) throw new Error(`backup destination already exists: ${dest}`);

    // A read-only connection is a viewer: it can never corrupt the storage,
    // and even with the durable server writing concurrently, VACUUM INTO
    // reads one committed snapshot through the standard locking protocol.
    const source = new DatabaseSync(storage, { readOnly: true });
    try {
        source.prepare("VACUUM INTO ?").run(dest);
    } finally {
        source.close();
    }

    let bytes: number;
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
        const check = String((copy.prepare("PRAGMA quick_check").get() as { quick_check?: unknown }).quick_check ?? "");
        if (check !== "ok") throw new Error(`backup verification failed (quick_check: ${check}): ${dest}`);
        bytes = statSync(dest).size;
    } finally {
        copy.close();
    }

    const keep = options.keep ?? 10;
    const pruned: string[] = [];
    if (keep > 0) {
        const pattern = new RegExp(`^${prefix}-\\d{8}-\\d{6}\\.sqlite$`);
        const backups = readdirSync(outDir).filter((name) => pattern.test(name)).sort(); // timestamp sorts lexicographically
        for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
            const path = join(outDir, name);
            rmSync(path);
            pruned.push(path);
        }
    }

    return { dest, bytes, check: "ok", pruned };
}

function main(argv: string[]): void {
    let storage: string | undefined;
    let outDir: string | undefined;
    let keep: number | undefined;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        if (arg === "--out") outDir = argv[++i];
        else if (arg === "--keep") keep = Number.parseInt(argv[++i] ?? "", 10);
        else if (arg === "--help" || arg === "-h") return void console.log(USAGE);
        else if (arg.startsWith("--")) throw new Error(`unknown option: ${arg}\n\n${USAGE}`);
        else if (storage === undefined) storage = arg;
        else throw new Error(`unexpected argument: ${arg}\n\n${USAGE}`);
    }
    if (keep !== undefined && (Number.isNaN(keep) || keep < 0)) throw new Error("--keep must be a non-negative integer");

    const result = backupStorage({ storage: storage ?? defaultStorage(), outDir, keep });
    console.log(`Backed up ${result.dest} (${(result.bytes / 1024).toFixed(1)} KiB), quick_check ok.`);
    for (const pruned of result.pruned) console.log(`Pruned old backup ${pruned}`);
}

const USAGE = `Usage: npm run backup -- [storage] [--out DIR] [--keep N]

  storage   Path to a durable agent storage (default: $DURABLE_BRIDGE_STORAGE,
            or ~/.pi/agent/data/durable-bridge.sqlite).
  --out     Directory for the backup (default: <storage dir>/backups).
  --keep    Prune older backups of this storage beyond N (default 10; 0 disables).

Safe against a live writer: the source is opened read-only and VACUUM INTO
copies one committed snapshot; the copy is verified with quick_check.`;

// Run as a CLI (`node scripts/backup-storage.ts`), importable as a module otherwise.
if (isAbsolute(process.argv[1] ?? "") && resolve(process.argv[1]!) === resolve(new URL(import.meta.url).pathname)) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(`backup failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    }
}
