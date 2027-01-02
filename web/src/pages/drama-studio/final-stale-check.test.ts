import test from "node:test";
import assert from "node:assert/strict";
import { deriveFinalStale } from "./use-studio-data";

const production = (finalResource?: Record<string, unknown>) => ({
    revision: 1,
    draft: { director: { workflow: finalResource ? { finalResource } : {} } },
}) as never;

const clip = (overrides: Record<string, unknown>) => ({
    id: "c1", title: "段1", storageKey: "video:x", duration: 5, status: "success", inputOutdated: false, ...overrides,
});

test("无成片不算过期；stale=true（重新改编写入的显式标记）算过期", () => {
    assert.equal(deriveFinalStale(production(), [clip({})]), false);
    assert.equal(deriveFinalStale(production({ storageKey: "video:final", stale: true }), [clip({})]), true);
    assert.equal(deriveFinalStale(production({ storageKey: "video:final", stale: false }), [clip({})]), false);
});

test("段输入 hash 变化（inputOutdated）不再单独判成片过期", () => {
    // inputOutdated 是段级标记：合成落库后不清、且先于段视频重新生成置真。
    // 只凭它判过期会把刚合成的成片误标过期（第4集 20:50 合成被 8 段过期标记误报）。
    assert.equal(deriveFinalStale(production({ storageKey: "video:final", at: "2026-01-01T00:00:00Z" }), [clip({ inputOutdated: true })]), false);
    // 当前段视频晚于成片合成时间才算过期（未进成片），与 inputOutdated 无关。
    assert.equal(deriveFinalStale(production({ storageKey: "video:final", at: "2026-01-01T00:00:00Z" }), [clip({ inputOutdated: true, generatedAt: "2026-01-01T00:10:00Z" })]), true);
});

test("段视频晚于成片合成 → 成片过期；早于则不过期", () => {
    const p = production({ storageKey: "video:final", at: "2026-01-01T00:00:00Z" });
    assert.equal(deriveFinalStale(p, [clip({ generatedAt: "2026-01-01T00:10:00Z" })]), true);
    assert.equal(deriveFinalStale(p, [clip({ generatedAt: "2025-12-31T23:00:00Z" })]), false);
    assert.equal(deriveFinalStale(p, [clip({})]), false);
});

test("有序成片回执识别更早的换片、同素材换日志、移段与缺段", () => {
    const a = { targetId: "a", nodeId: "node", segmentId: "a1", storageKey: "video:a2", duration: 2, generationLogId: "a2" };
    const b = { targetId: "b", nodeId: "node", segmentId: "b1", storageKey: "video:b", duration: 3, generationLogId: "b" };
    const p = (ids: string[]) => ({ draft: { director: {
        source: { segments: ids.map(id => ({ id })) },
        workflow: { finalResource: { storageKey: "video:final", clipManifest: { version: 1, clips: [a, b] } } },
    } } }) as never;
    const live = (x: typeof a) => ({ ...x, id: x.segmentId, selectedStorageKey: x.storageKey });
    assert.equal(deriveFinalStale(p(["a", "b"]), [live(b), live(a)]), false);
    assert.equal(deriveFinalStale(p(["a", "b"]), [live({ ...a, generationLogId: "a1" }), live(b)]), true);
    assert.equal(deriveFinalStale(p(["a", "b"]), [live({ ...a, storageKey: "video:a1" }), live(b)]), true);
    assert.equal(deriveFinalStale(p(["b", "a"]), [live(a), live(b)]), true);
    assert.equal(deriveFinalStale(p(["a", "b"]), [live(a)]), true);
    assert.equal(deriveFinalStale(p(["a", "b"]), [], false), false);
});

test("成片清单时长按实际生成秒数记录；旧清单记分镜计划秒数也算同一输入", () => {
    const old = { targetId: "a", nodeId: "node", segmentId: "a1", storageKey: "video:a", duration: 13, generationLogId: "a" };
    const manifest = (duration: number) => ({ draft: { director: {
        source: { segments: [{ id: "a" }] },
        workflow: { finalResource: { storageKey: "video:final", clipManifest: { version: 1, clips: [{ ...old, duration }] } } },
    } } }) as never;
    const live = (duration: number, videoDurationSec?: number) => ({ id: "a1", nodeId: "node", targetId: "a", storageKey: "video:a",
        duration, ...(videoDurationSec ? { videoDurationSec } : {}), generationLogId: "a", selectedStorageKey: "video:a" });
    assert.equal(deriveFinalStale(manifest(13), [live(13, 13.7)]), false, "旧清单 13s（分镜计划）对实际生成 13.7s：同一输入不算过期");
    assert.equal(deriveFinalStale(manifest(13.7), [live(13, 13.7)]), false, "新清单 13.7s（实际生成）对实际 13.7s：匹配");
    assert.equal(deriveFinalStale(manifest(13.7), [live(13, 14.5)]), true, "实际生成时长变了才算过期");
});
