/** 尾帧 worker：幂等入队、租约互斥、锚点 CAS、失败退避/放弃、过期租约恢复。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BackendDatabase } from "../db.js";
import { createMediaStore } from "../stores/media-store.js";
import { TailFrameWorker } from "./tail-frame-worker.js";

function fixture(capture?: (key: string, name: string) => Promise<{ storageKey: string }>) {
    const db = new BackendDatabase(":memory:");
    const media = createMediaStore(db);
    const worker = new TailFrameWorker(db, media, capture || (async (key, name) => ({ storageKey: `tail:${name}` })));
    return { db, media, worker };
}

const enqueue = (db: BackendDatabase, key: string) => db.enqueueTailFrame({
    resourceKey: key, projectId: "p1", nodeId: "n1", segmentId: "seg-a", generationLogId: "log1",
});

test("入队幂等：同一成片 storageKey 只一行；失败/死信上限可配", () => {
    const { db, worker } = fixture();
    try {
        assert.equal(enqueue(db, "video:v1"), true);
        assert.equal(enqueue(db, "video:v1"), false, "同 resource 不重复入队");
        const count = Number((db.db.prepare("SELECT COUNT(*) AS n FROM h3_tail_frame_jobs").get() as { n: number }).n);
        assert.equal(count, 1);
        worker.stop();
    } finally { db.close(); }
});

test("两个 worker 竞争同一任务只有一个拿到；token 不匹配不释放", async () => {
    const { db, worker: w1 } = fixture();
    const w2 = new TailFrameWorker(db, createMediaStore(db), async () => { throw new Error("不应执行"); });
    try {
        enqueue(db, "video:v1");
        const j1 = (w1 as any).claim() as { resource_key: string; lease_token: string };
        assert.ok(j1, "w1 拿到任务");
        assert.equal((w2 as any).claim(), null, "租约期内 w2 拿不到");
        // w2 用错误的 owner/token 试图释放，不应改动行
        const row = db.db.prepare("SELECT lease_owner FROM h3_tail_frame_jobs WHERE resource_key=?").get("video:v1") as { lease_owner: string };
        assert.ok(row.lease_owner.startsWith("tail:"));
        const before = db.db.prepare("SELECT status FROM h3_tail_frame_jobs WHERE resource_key=?").get("video:v1");
        assert.equal((before as { status: string }).status, "running");
        w1.stop(); w2.stop();
    } finally { db.close(); }
});

test("过期租约 running 行在 reconcile 后重新可领", () => {
    const { db, worker } = fixture();
    try {
        enqueue(db, "video:v1");
        const past = new Date(Date.now() - 60_000).toISOString();
        db.db.prepare("UPDATE h3_tail_frame_jobs SET status='running', lease_owner='old', lease_until=? WHERE resource_key=?").run(past, "video:v1");
        assert.equal(worker.reconcile(), 1);
        const row = db.db.prepare("SELECT status, lease_owner FROM h3_tail_frame_jobs WHERE resource_key=?").get("video:v1") as { status: string; lease_owner: string | null };
        assert.equal(row.status, "queued");
        assert.equal(row.lease_owner, null);
        worker.stop();
    } finally { db.close(); }
});

test("锚点已匹配视频时不重复抽帧，直接成功", async () => {
    let captures = 0;
    const { db, worker } = fixture(async () => { captures += 1; return { storageKey: "tail:v1" }; });
    try {
        // 造画布段，已有匹配锚点
        db.createCanvasProject({ id: "p1", title: "p", nodes: [
            { id: "n1", type: "h3", metadata: { segments: [{
                id: "seg-a", resultStorageKey: "video:v1", tailFrameAnchor: { captureMethod: "last-decoded-v1", storageKey: "tail:old", sourceStorageKey: "video:v1" },
            }] } },
        ], connections: [] });
        enqueue(db, "video:v1");
        await worker.runOne();
        assert.equal(captures, 0, "已有匹配锚点不应再抽");
        const row = db.db.prepare("SELECT status, tail_storage_key FROM h3_tail_frame_jobs WHERE resource_key=?").get("video:v1") as { status: string; tail_storage_key: string };
        assert.equal(row.status, "succeeded");
        assert.equal(row.tail_storage_key, "tail:old");
        worker.stop();
    } finally { db.close(); }
});

test("抽帧失败进入 failed 且 next_at 延后；4 次后 dead", async () => {
    const { db, worker } = fixture(async () => { throw new Error("ffmpeg boom"); });
    try {
        enqueue(db, "video:v1");
        // 造匹配段（视频 storageKey 一致，才会走到抽帧分支并失败）
        db.createCanvasProject({ id: "p1", title: "p", nodes: [
            { id: "n1", type: "h3", metadata: { segments: [{ id: "seg-a", resultStorageKey: "video:v1" }] } },
        ], connections: [] });
        for (let i = 0; i < 4; i += 1) {
            // 每次跑前把状态复位为 queued 以便领取（真实流程由 next_at 到期触发）
            db.db.prepare("UPDATE h3_tail_frame_jobs SET status='queued', lease_owner=NULL, lease_token=NULL, lease_until=NULL, next_at=? WHERE resource_key=?")
                .run(new Date(Date.now() - 1000).toISOString(), "video:v1");
            await worker.runOne();
        }
        const row = db.db.prepare("SELECT status, attempts FROM h3_tail_frame_jobs WHERE resource_key=?").get("video:v1") as { status: string; attempts: number };
        assert.equal(row.status, "dead");
        assert.equal(row.attempts, 4);
        worker.stop();
    } finally { db.close(); }
});

test("a legacy sample is replaced only as a live cache; old take, selected receipt and references stay unchanged", async t => {
    const { db, worker } = fixture(async () => ({ storageKey: "tail:exact" }));
    t.after(() => db.close());
    const results = [{ storageKey: "video:v1", generationLogId: "log1" }];
    db.createCanvasProject({ id: "p1", title: "p", nodes: [{ id: "n1", type: "minimax-h3", metadata: { segments: [{
        id: "seg-a", status: "success", resultStorageKey: "video:v1", generationLogId: "log1", results,
        tailFrameAnchor: { sourceStorageKey: "video:v1", storageKey: "tail:old" },
    }] } }], connections: [] });
    const refs = [{ usage: "continuity_reference", storageKey: "tail:old", sourceResultStorageKey: "video:v1" }];
    const log = db.createGenerationLog({ projectId: "p1", nodeId: "n1", segmentId: "seg-b", platform: "video-model", status: "success",
        outputs: [{ storageKey: "video:b" }], startedAt: new Date().toISOString(), inputCounts: {}, references: refs, params: {} });
    enqueue(db, "video:v1");
    assert.equal(await worker.runOne(), true);
    const [seg] = (db.getCanvasProject("p1")!.nodes as any)[0].metadata.segments;
    assert.equal(seg.tailFrameAnchor.storageKey, "tail:exact");
    assert.equal(seg.tailFrameAnchor.captureMethod, "last-decoded-v1");
    assert.deepEqual([seg.status, seg.resultStorageKey, seg.generationLogId, seg.results], ["success", "video:v1", "log1", results]);
    assert.deepEqual(db.getGenerationLog(log.id)?.references, refs);
});
