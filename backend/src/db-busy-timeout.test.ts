import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackendDatabase } from "./db.js";

test("写锁排队：Backend 连接带 busy_timeout，短时并发写不会立刻 database is locked", t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "db-busy-"));
    const db = new BackendDatabase(path.join(directory, "runtime.sqlite"));
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const timeout = db.db.prepare("PRAGMA busy_timeout").get() as { timeout?: number };
    assert.equal(Number(timeout.timeout), 5000, "并发写要等待而不是立刻抛 database is locked");
    const journal = db.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
    assert.equal(String(journal.journal_mode).toLowerCase(), "wal");
});
