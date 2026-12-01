import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { readCheckpoint } from "../drama/media-recovery.js";
import { CanvasH3Runner } from "./h3-runner.js";
const localProvider = () => ({ ready: () => false, queue: { select: () => "local", unreserve() {} } });

function fixture(t: TestContext) {
    const directory = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "h3-recovery-"));
    const db = new BackendDatabase(join(directory, "tasks.sqlite"));
    const stores = createStores(db);
    const events = new BackendEventBus();
    stores.projects.create({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [
        { id: "clip-a", prompt: "A bell.", mode: "t2v", duration: 4 },
    ] } }], connections: [] });
    const comfy = { async run() { return null as never; }, resume() {}, cancel() {} };
    const runner = () => new CanvasH3Runner(stores, events, comfy as never, localProvider() as never);
    t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
    return { stores, events, runner, directory };
}

function seedArchiveFailure(f: ReturnType<typeof fixture>) {
    // 子任务已拿到视频结果，但保存/回写失败（archive 层）。
    const bytes = Buffer.from("recovered-video-bytes");
    const storageKey = "video:recovered";
    const media = f.stores.media.store(bytes, { mimeType: "video/mp4", storageKey, category: "output" });
    assert.equal(media.storageKey, storageKey);
    const child = f.stores.tasks.create("child", "canvas-video", { projectId: "p", nodeId: "n", segmentId: "clip-a" } as never,
        { canvasBinding: { projectId: "p", nodeId: "n", segmentId: "clip-a" } });
    f.stores.tasks.update(child.id, { status: "running", result: { media: [{ storageKey, mimeType: "video/mp4", url: `/media/${encodeURIComponent(storageKey)}` }] } });
    // 归档失败现场：segment 仍绑定该任务（CAS 回写前置）。
    f.stores.projects.applyOperations("p", undefined, [
        { type: "update_h3_segment", nodeId: "n", segmentId: "clip-a", patch: { status: "loading", runtimeTaskId: child.id } },
    ], { runtimeWrite: true });
    const before = f.stores.tasks.list().length;
    // 通过 runner 私有的 fail 触发（模拟归档失败）。
    (f.runner() as any).fail(child.id, new Error("归档失败：回写 Clip 存储异常"));
    return { child, before };
}

test("archive 失败时落 checkpoint（只存本地 storageKey，不存签名 URL）", async (t) => {
    const f = fixture(t);
    const { child } = seedArchiveFailure(f);
    const failed = f.stores.tasks.get(child.id)!;
    assert.equal(failed.status, "failed");
    const cp = readCheckpoint(failed.params)!;
    assert.ok(cp, "checkpoint 应落盘");
    assert.equal(cp.items[0].storageKey, "video:recovered");
    assert.equal(String(failed.params?.mediaRecovery).includes("https"), false);
});

test("recoverTaskMedia 用同一 task 只重放回写，不新建 task、不重新生成", async (t) => {
    const f = fixture(t);
    const { child, before } = seedArchiveFailure(f);
    const ok = await f.runner().recoverTaskMedia(child.id);
    assert.equal(ok, true);
    const done = f.stores.tasks.get(child.id)!;
    assert.equal(done.status, "succeeded");
    assert.equal(String(done.result?.recoveredFromCheckpoint || "").length > 0, true);
    assert.equal(f.stores.tasks.list().length, before, "没有新建 task（不重新生成/不扣费）");
    // 幂等：再恢复一次不会改变成功态。
    assert.equal(await f.runner().recoverTaskMedia(child.id), false);
});

test("无 checkpoint 的失败 task 不可恢复（交给常规重试）", async (t) => {
    const f = fixture(t);
    const child = f.stores.tasks.create("plain", "canvas-video", { projectId: "p" } as never, {});
    f.stores.tasks.update(child.id, { status: "failed", error: "生成失败" });
    assert.equal(await f.runner().recoverTaskMedia(child.id), false);
});

test("fail() 自动 requeue：递增 attempts 写回 checkpoint，防无限循环", async (t) => {
    const f = fixture(t);
    const { child } = seedArchiveFailure(f);
    const failed = f.stores.tasks.get(child.id)!;
    const cp = readCheckpoint(failed.params)!;
    assert.equal(cp.attempts, 1, "fail 后立即记一次自动尝试");
    assert.equal(failed.status, "failed", "延时期间仍是失败态，不会立刻改成功");
});

test("超预算/无凭证不调度自动恢复", async (t) => {
    const f = fixture(t);
    const child = f.stores.tasks.create("exhausted", "canvas-video", { projectId: "p" } as never, {});
    const exhausted = { version: 1 as const, startedAt: Date.now() - 21 * 60_000, attempts: 4, manualAttempts: 0, lastManualAt: 0,
        items: [{ storageKey: "video:x", mimeType: "video/mp4" }], stage: "archive", fingerprint: "x" };
    f.stores.tasks.update(child.id, { status: "failed", error: "归档失败", params: { mediaRecovery: exhausted } });
    const runner = f.runner();
    const scheduled = runner.reconcileRecovery();
    assert.equal(scheduled, 0, "超窗/超预算不重新调度");
});

test("启动扫描 reconcileRecovery 对可恢复 task 重新挂调度", async (t) => {
    const f = fixture(t);
    const child = f.stores.tasks.create("pending", "canvas-video", { projectId: "p" } as never, {});
    const cp = { version: 1 as const, startedAt: Date.now(), attempts: 1, manualAttempts: 0, lastManualAt: 0,
        items: [{ storageKey: "video:y", mimeType: "video/mp4" }], stage: "archive", fingerprint: "y" };
    f.stores.tasks.update(child.id, { status: "failed", error: "归档失败", params: { mediaRecovery: cp } });
    const runner = f.runner();
    assert.equal(runner.reconcileRecovery(), 1, "重新挂上一次调度");
    assert.equal(runner.reconcileRecovery(), 0, "重复扫描不重复挂（去重）");
    assert.equal(f.stores.tasks.get(child.id)!.params?.mediaRecovery?.attempts, 2, "重挂也递增 attempts");
});
