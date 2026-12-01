/** 写请求回执表：同 operationId 同请求可幂等取回，不同请求拒绝复用。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_OPERATION_RECEIPTS_DDL } from "./database-schema.js";
import { BackendDatabase } from "./db.js";

test("operation receipt 按 operationId + scope + hash 幂等取回", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-receipts-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_OPERATION_RECEIPTS_DDL);
    seed.close();
    const raw = new DatabaseSync(file);
    // 只测回执表方法，不初始化整库（那需要完整 schema 版本历史）。
    const db = Object.create(BackendDatabase.prototype) as BackendDatabase & { db: DatabaseSync };
    db.db = raw;
    try {
        assert.equal(db.getOperationReceipt("op-1", "script-proposal", "hash-a"), null);
        db.putOperationReceipt("op-1", "script-proposal", "hash-a", { text: "分场正文" });
        assert.deepEqual(db.getOperationReceipt("op-1", "script-proposal", "hash-a"), { text: "分场正文" });
        assert.equal(db.getOperationReceipt("op-1", "script-proposal", "hash-b"), null, "不同请求哈希不能复用回执");
        assert.equal(db.getOperationReceiptHash("op-1", "script-proposal"), "hash-a");
        assert.equal(db.getOperationReceiptHash("op-1", "other-scope"), null);
        db.putOperationReceipt("op-1", "script-proposal", "hash-b", { text: "新正文" });
        assert.deepEqual(db.getOperationReceipt("op-1", "script-proposal", "hash-b"), { text: "新正文" });
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
