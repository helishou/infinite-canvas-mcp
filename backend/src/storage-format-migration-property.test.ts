/**
 * 属性测试：schema 52 → 当前存储格式的迁移幂等与往返一致。
 *
 * 对应历史 bug 区：迁移重跑改写已迁移数据、压缩规则漂移、坏数据吞掉整库迁移。
 * 钉住的不变量：
 * 1. 幂等：一次成功迁移后再次运行，updated=0 且所有单元格字节不变。
 * 2. 往返：迁移后每个单元格 readMigrationJsonText 都能还原原始 JSON 文本。
 * 3. 编码规则：回执列一律 ICBR1 Brotli blob；非回执列「小文本留原文、压不小留原文」。
 * 4. 拒绝路径：未知 BLOB / 损坏 gzip / 非法 JSON 整笔拒绝，错误不泄露载荷内容，
 *    调用方回滚后先前的合法行保持原样。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { compressStoredJsonText } from "./json-storage.js";
import { migrateStorageFormat, readMigrationJsonText } from "./storage-format-migration.js";

const SCHEMA = `
CREATE TABLE episode_production_operations(operation_id TEXT PRIMARY KEY,receipt_json);
CREATE TABLE canvas_production_operations(operation_id TEXT PRIMARY KEY,receipt_json);
CREATE TABLE production_preparations(operation_id TEXT PRIMARY KEY,receipt_json);
CREATE TABLE tasks(id TEXT PRIMARY KEY,input_json,params_json);
CREATE TABLE canvas_operation_batches(operation_id TEXT PRIMARY KEY,operations_json,results_json);
CREATE TABLE generation_logs(id TEXT PRIMARY KEY,params_json);`;

function fixture(t: test.TestContext) {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA);
    t.after(() => { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); });
    return db;
}

/** 8 个受迁移管辖的单元格：表、键列、值列、是否回执列。键统一为 row-<index>。 */
const CELL_SPECS = [
    ["episode_production_operations", "operation_id", "receipt_json", true],
    ["canvas_production_operations", "operation_id", "receipt_json", true],
    ["production_preparations", "operation_id", "receipt_json", true],
    ["tasks", "id", "input_json", false],
    ["tasks", "id", "params_json", false],
    ["canvas_operation_batches", "operation_id", "operations_json", false],
    ["canvas_operation_batches", "operation_id", "results_json", false],
    ["generation_logs", "id", "params_json", false],
] as const;

function mulberry32(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

const KEYS = ["alpha", "beta", "gamma", "delta", "epsilon", "参数", "数值", "名称", "备注", "状态"];
const WORDS = ["画布", "制作", "镜头", "回执", "任务", "批次", "日志", "参数", "状态", "备注", "padding"];

function randomPayload(rand: () => number): string {
    const build = (depth: number): unknown => {
        if (depth <= 0) {
            const pick = rand();
            if (pick < 0.4) return WORDS[Math.floor(rand() * WORDS.length)] + Math.floor(rand() * 1000);
            if (pick < 0.6) return Math.floor(rand() * 100000);
            if (pick < 0.7) return rand() < 0.5;
            if (pick < 0.85) return [build(depth - 1), build(depth - 1)];
            return null;
        }
        const object: Record<string, unknown> = {};
        const keyCount = 1 + Math.floor(rand() * 5);
        for (let index = 0; index < keyCount; index += 1) object[KEYS[Math.floor(rand() * KEYS.length)] + index] = build(depth - 1);
        return object;
    };
    let text = JSON.stringify(build(1 + Math.floor(rand() * 3)));
    // 混合 1024 字节阈值两侧：一半目标压到阈值下，一半撑到阈值上。
    const targetBytes = rand() < 0.5 ? 1 + Math.floor(rand() * 1023) : 1024 + Math.floor(rand() * 8000);
    while (Buffer.byteLength(text, "utf8") < targetBytes) {
        text = text.slice(0, -1) + `,"pad":"${WORDS[Math.floor(rand() * WORDS.length)].repeat(1 + Math.floor(rand() * 20))}"}`;
    }
    return text;
}

function randomEncoding(rand: () => number, text: string): { value: string | Uint8Array; kind: string } {
    const pick = rand();
    if (pick < 0.4) return { value: text, kind: "text" };
    if (pick < 0.7) return { value: gzipSync(Buffer.from(text, "utf8")), kind: "gzip" };
    return { value: compressStoredJsonText(text), kind: "brotli" };
}

function insert(db: DatabaseSync, table: string, key: string, column: string, keyValue: string, value: string | Uint8Array) {
    db.prepare(`INSERT INTO "${table}"("${key}","${column}") VALUES(?,?)`).run(keyValue, value);
}

function readCell(db: DatabaseSync, table: string, key: string, column: string, keyValue: string) {
    return db.prepare(`SELECT "${column}" AS value,typeof("${column}") AS kind FROM "${table}" WHERE "${key}"=?`).get(keyValue) as { value: string | Uint8Array; kind: string };
}

function snapshot(db: DatabaseSync): Buffer[] {
    return CELL_SPECS.map(([table, key, column], index) => {
        const cell = readCell(db, table, key, column, `row-${index}`);
        return cell.value instanceof Uint8Array ? Buffer.from(cell.value) : Buffer.from(String(cell.value), "utf8");
    });
}

test("property: 随机行迁移后幂等、字节稳定、往返还原原文", (t) => {
    for (let seed = 1; seed <= 12; seed += 1) {
        const rand = mulberry32(seed * 31337);
        const db = fixture(t);
        const expected: string[] = [];
        const origins: string[] = [];
        CELL_SPECS.forEach(([table, key, column], index) => {
            const text = randomPayload(rand);
            expected.push(text);
            // 第 0 格强制大文本 gzip，保证每次至少有一行被迁移。
            const encoded = index === 0
                ? { value: gzipSync(Buffer.from(text, "utf8")), kind: "gzip" }
                : randomEncoding(rand, text);
            origins.push(encoded.kind);
            insert(db, table, key, column, `row-${index}`, encoded.value);
        });
        db.exec("BEGIN");
        const first = migrateStorageFormat(db);
        db.exec("COMMIT");
        assert.ok(first.updated >= 1, `seed ${seed}: 首跑至少迁移一行`);
        assert.ok(first.beforeBytes > 0 && first.afterBytes > 0, `seed ${seed}: 字节统计为正`);

        // 幂等：第二跑 updated=0 且全部字节不变。
        const before = snapshot(db);
        db.exec("BEGIN");
        const second = migrateStorageFormat(db);
        db.exec("COMMIT");
        assert.equal(second.updated, 0, `seed ${seed}: 重跑仍有更新`);
        assert.deepEqual(snapshot(db), before, `seed ${seed}: 重跑改动了字节`);

        // 往返 + 编码规则。
        CELL_SPECS.forEach(([table, key, column, receipt], index) => {
            const cell = readCell(db, table, key, column, `row-${index}`);
            assert.equal(readMigrationJsonText(cell.value), expected[index], `seed ${seed} cell ${index}: 往返不一致`);
            const rawBytes = Buffer.byteLength(expected[index], "utf8");
            if (receipt) {
                assert.equal(cell.kind, "blob", `seed ${seed} cell ${index}: 回执列必须是 blob`);
                assert.equal(Buffer.from(cell.value as Uint8Array).subarray(0, 5).toString(), "ICBR1");
            } else if (origins[index] === "brotli") {
                assert.equal(cell.kind, "blob", `seed ${seed} cell ${index}: 原有 Brotli 单元格应原样保留`);
                assert.equal(Buffer.from(cell.value as Uint8Array).subarray(0, 5).toString(), "ICBR1");
            } else if (rawBytes < 1024) {
                assert.equal(cell.kind, "text", `seed ${seed} cell ${index}: 小文本应保留为 text`);
                assert.equal(cell.value, expected[index]);
            } else {
                const compressed = compressStoredJsonText(expected[index]);
                if (compressed.byteLength < rawBytes) {
                    assert.equal(cell.kind, "blob", `seed ${seed} cell ${index}: 压得更小应转 Brotli`);
                    assert.equal(Buffer.from(cell.value as Uint8Array).subarray(0, 5).toString(), "ICBR1");
                } else {
                    assert.equal(cell.kind, "text", `seed ${seed} cell ${index}: 压不小应保留 text`);
                }
            }
        });
    }
});

test("property: 未知 BLOB、损坏 gzip、非法 JSON 整笔拒绝且不泄露载荷", (t) => {
    const secret = "private-payload-value-must-not-leak";
    const cases: Array<[string, unknown, RegExp]> = [
        ["unknown-blob", Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d]), /unknown BLOB format/],
        ["corrupt-gzip", gzipSync(Buffer.from([0xff, 0xfe, 0xfd])), /corrupt encoded JSON/],
        ["invalid-json", `{"secret":"${secret}",broken`, /invalid JSON/],
    ];
    for (const [name, bad, pattern] of cases) {
        const db = fixture(t);
        // 合法回执行：超过 1024 字节 → 首跑必然被改写为 ICBR1，回滚断言因此可区分原值。
        const padded = `${JSON.stringify({ ok: true, note: "合法行" }).slice(0, -1)},"pad":"${"回".repeat(600)}"}`;
        insert(db, "episode_production_operations", "operation_id", "receipt_json", "row-good", compressStoredJsonText(padded));
        insert(db, "tasks", "id", "input_json", "row-bad", bad);
        db.exec("BEGIN");
        let thrown: unknown;
        try { migrateStorageFormat(db); } catch (error) { thrown = error; }
        assert.ok(thrown instanceof Error, `${name}: 应拒绝迁移`);
        assert.match(thrown.message, pattern, `${name}: 错误类型不符`);
        assert.equal(thrown.message.includes(secret), false, `${name}: 错误泄露了载荷内容`);
        // 调用方回滚后，合法行保持原样（仍是迁移前的 ICBR1 原文）。
        db.exec("ROLLBACK");
        const intact = readCell(db, "episode_production_operations", "operation_id", "receipt_json", "row-good");
        assert.equal(intact.kind, "blob");
        assert.equal(readMigrationJsonText(intact.value), padded);
    }
});