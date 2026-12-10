/**
 * backupStorage: safe copies of a storage, even while another connection has
 * it open and is writing. The source is only ever opened read-only (a
 * viewer), and VACUUM INTO does the copy inside one read transaction — the
 * same locking protocol a live durable server cooperates with.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backupStorage } from "../scripts/backup-storage.ts";

const dir = mkdtempSync(join(tmpdir(), "backup-test-"));
const storage = join(dir, "durable-bridge.sqlite");

function seed(rows: number): void {
    const db = new DatabaseSync(storage);
    db.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, text TEXT)");
    db.exec("DELETE FROM entries"); // seed() is absolute, not cumulative
    const insert = db.prepare("INSERT INTO entries (text) VALUES (?)");
    for (let i = 0; i < rows; i++) insert.run(`row ${i}`);
    db.close();
}

after(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("backupStorage", () => {
    it("copies a quiet storage and verifies the copy", () => {
        seed(3);
        const result = backupStorage({ storage, outDir: join(dir, "out1") });
        assert.match(result.dest, /out1\/durable-bridge-backup-\d{8}-\d{6}\.sqlite$/);
        assert.equal(result.check, "ok");
        assert.ok(result.bytes > 0);
        assert.deepEqual(result.pruned, []);

        const copy = new DatabaseSync(result.dest, { readOnly: true });
        const rows = copy.prepare("SELECT count(*) AS n FROM entries").get() as { n: number };
        copy.close();
        assert.equal(rows.n, 3);
    });

    it("is safe against a live writer: reads one committed snapshot", () => {
        seed(10);
        const writer = new DatabaseSync(storage); // a concurrent connection, held open
        try {
            const result = backupStorage({ storage, outDir: join(dir, "out2") });
            assert.equal(result.check, "ok");
            const copy = new DatabaseSync(result.dest, { readOnly: true });
            const rows = copy.prepare("SELECT count(*) AS n FROM entries").get() as { n: number };
            copy.close();
            assert.equal(rows.n, 10); // the whole committed state, no torn reads
        } finally {
            writer.close();
        }
    });

    it("prunes older backups of the same storage beyond keep", () => {
        seed(1);
        const outDir = join(dir, "out3");
        mkdirSync(outDir);
        // Plant fake older backups sharing the naming scheme.
        for (const stamp of ["20250101-000003", "20250101-000004"]) {
            const handle = openSync(join(outDir, `durable-bridge-backup-${stamp}.sqlite`), "w");
            closeSync(handle);
        }
        // keep: 1 → the current backup stays, both planted ones are pruned.
        const result = backupStorage({ storage, outDir, keep: 1 });
        assert.deepEqual(
            result.pruned.map((path) => path.split("/").pop()),
            ["durable-bridge-backup-20250101-000003.sqlite", "durable-bridge-backup-20250101-000004.sqlite"],
        );
    });

    it("refuses a missing storage and never overwrites a destination", () => {
        assert.throws(() => backupStorage({ storage: join(dir, "nope.sqlite"), outDir: join(dir, "out4") }), /ENOENT/);
        // Destination collision: same storage, same out dir, same second → same filename.
        seed(1);
        const outDir = join(dir, "collide");
        backupStorage({ storage, outDir, keep: 0 });
        assert.throws(() => backupStorage({ storage, outDir, keep: 0 }), /backup destination already exists/);
    });

    it("leaves files that are not backups of this storage alone", () => {
        seed(1);
        const outDir = join(dir, "out5");
        mkdirSync(outDir);
        writeFileSync(join(outDir, "unrelated.sqlite"), "not a backup");
        writeFileSync(join(outDir, "other-storage-backup-20250101-000000.sqlite"), "");
        const result = backupStorage({ storage, outDir, keep: 0 });
        assert.deepEqual(result.pruned, []); // keep 0 disables pruning entirely
    });
});
