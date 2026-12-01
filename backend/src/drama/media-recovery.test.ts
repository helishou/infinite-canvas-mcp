import assert from "node:assert/strict";
import test from "node:test";
import {
    buildMediaCheckpoint, readCheckpoint, canAutoRecover, canManualRecover,
    nextRecoveryDelay, markAutoAttempt, markManualAttempt, publicRecoverySummary,
    MEDIA_RECOVERY_DELAYS_MS, MEDIA_RECOVERY_WINDOW_MS,
} from "./media-recovery.js";

const NOW = 1_700_000_000_000;
const result = { media: [{ storageKey: "video:seg1", mimeType: "video/mp4", bytes: 1024 }, { storageKey: "image:ref1", mimeType: "image/png" }] };

test("buildMediaCheckpoint 从结果提取本地归档凭证，签名 URL 一律不落", () => {
    const cp = buildMediaCheckpoint(result, "archive", NOW)!;
    assert.ok(cp);
    assert.equal(cp.items.length, 2);
    assert.equal(cp.items[0].storageKey, "video:seg1");
    assert.equal(cp.startedAt, NOW);
    assert.equal(cp.attempts, 0);
    // 签名/内联 URL 不落凭证。
    const cp2 = buildMediaCheckpoint({ media: [{ url: "https://cdn/x.mp4?sign=abc", mimeType: "video/mp4" }] }, "download", NOW);
    assert.equal(cp2, null);
    // 相对 /media 路径可解析为 storageKey。
    const cp3 = buildMediaCheckpoint({ media: [{ url: "/media/image%3Aref", mimeType: "image/png" }] }, "download", NOW)!;
    assert.equal(cp3.items[0].storageKey, "image:ref");
});

test("checkpoint 读写往返，fingerprint 稳定（同一结果不重复落凭证）", () => {
    const cp = buildMediaCheckpoint(result, "archive", NOW)!;
    const back = readCheckpoint({ mediaRecovery: cp })!;
    assert.deepEqual(back.items, cp.items);
    assert.equal(back.fingerprint, cp.fingerprint);
    assert.equal(buildMediaCheckpoint(result, "archive", NOW)!.fingerprint, cp.fingerprint);
    // 坏数据不冒充 checkpoint。
    assert.equal(readCheckpoint({}), null);
    assert.equal(readCheckpoint({ mediaRecovery: { version: 1, items: [{ url: "https://x" }], startedAt: NOW } }), null);
});

test("canAutoRecover：失败态 + 未用尽预算 + 20 分钟窗口", () => {
    const cp = buildMediaCheckpoint(result, "archive", NOW)!;
    assert.equal(canAutoRecover(cp, "failed", NOW + 1000), true);
    assert.equal(canAutoRecover(cp, "succeeded", NOW + 1000), false);
    assert.equal(canAutoRecover(cp, "failed", NOW + MEDIA_RECOVERY_WINDOW_MS + 1), false);
    const exhausted = markAutoAttempt(markAutoAttempt(markAutoAttempt(markAutoAttempt(cp))));
    assert.equal(canAutoRecover(exhausted, "failed", NOW + 1000), false);
    assert.equal(MEDIA_RECOVERY_DELAYS_MS.length, 4);
});

test("退避序列 15s/60s/180s/600s + 抖动", () => {
    for (let i = 0; i < 4; i++) {
        const delay = nextRecoveryDelay(i);
        assert.ok(delay >= MEDIA_RECOVERY_DELAYS_MS[i] && delay < MEDIA_RECOVERY_DELAYS_MS[i] + 5000);
    }
    const clamped = nextRecoveryDelay(99);
    assert.ok(Number.isFinite(clamped) && clamped >= MEDIA_RECOVERY_DELAYS_MS[3], "越界钳到最后一档，不返回 NaN");
});

test("手动恢复：3 次上限 + 1 分钟冷却，手动后自动预算置满", () => {
    const cp = buildMediaCheckpoint(result, "archive", NOW)!;
    assert.equal(canManualRecover(cp, "failed", NOW), true);
    const after = markManualAttempt(cp, NOW);
    assert.equal(after.manualAttempts, 1);
    assert.equal(after.attempts, 4, "手动后自动预算置满");
    assert.equal(canManualRecover(after, "failed", NOW + 30_000), false, "冷却中");
    assert.equal(canManualRecover(after, "failed", NOW + 61_000), true);
    let many = cp;
    for (let i = 0; i < 3; i++) many = markManualAttempt(many, NOW + (i + 1) * 61_000);
    assert.equal(canManualRecover(many, "failed", NOW + 300_000), false, "3 次用尽");
});

test("publicRecoverySummary 脱敏：只给可恢复标志，不泄漏 storageKey", () => {
    const cp = buildMediaCheckpoint(result, "archive", NOW)!;
    const summary = publicRecoverySummary({ mediaRecovery: cp }, "failed")!;
    assert.equal(summary.canRecoverMedia, true);
    assert.equal(summary.items, 2);
    assert.equal(JSON.stringify(summary).includes("video:seg1"), false);
    assert.equal(publicRecoverySummary({}, "failed"), null);
});
