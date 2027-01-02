/** 队列详情：成功终态不显示历史失败为当前错误；精确日志的输入/产物与终态矛盾认领被拒。 */
import assert from "node:assert/strict";
import test from "node:test";
import { queueDetailCurrentError, pickQueueDetailLog, normalizeQueueDetailInputs, queueDetailInputIsImage } from "./studio-queue-detail.js";

test("终态成功 + 历史失败 error：当前错误信息为空（历史只留在尝试记录）", () => {
    assert.equal(queueDetailCurrentError({ status: "succeeded", error: "提交 ComfyUI 工作流失败：http://127.0.0.1:8188/prompt" }), "");
    assert.equal(queueDetailCurrentError({ status: "success", error: "boom" }), "");
    assert.equal(queueDetailCurrentError({ status: "completed", error: "boom" }), "");
});

test("失败终态保留当前错误；空错误始终为空", () => {
    assert.equal(queueDetailCurrentError({ status: "failed", error: "真实失败" }), "真实失败");
    assert.equal(queueDetailCurrentError({ status: "running", error: "" }), "");
    assert.equal(queueDetailCurrentError({ status: undefined, error: null }), "");
});

test("认领日志：成功作业认领到后来的失败日志时拒绝（不串话）", () => {
    const failedLater = { id: "log-failed", segmentId: "clip-a", status: "failed", runtimeTaskId: "child-failed", startedAt: "2026-12-12T04:49:30.000Z", params: {} };
    const picked = pickQueueDetailLog([failedLater], { segmentId: "seg-prod", jobStatus: "succeeded" });
    // segmentId 对不上生产段时本就不认领；用画布段 id 直接命中时终态矛盾必须拒绝
    const byCanvasSeg = pickQueueDetailLog([failedLater], { segmentId: "clip-a", jobStatus: "succeeded" });
    assert.equal(byCanvasSeg, undefined);
    assert.equal(picked, undefined);
});

test("认领日志：精确 runtimeTaskId 命中且终态一致时采用", () => {
    const ok = { id: "log-ok", segmentId: "clip-a", status: "success", runtimeTaskId: "child-ok", startedAt: "2026-12-08T17:33:03.000Z", params: {} };
    const picked = pickQueueDetailLog([ok], { runtimeTaskId: "child-ok", jobStatus: "succeeded" });
    assert.equal(picked?.id, "log-ok");
    // 父任务 id 不等于子任务日志 runtimeTaskId：前端精确查不到时返回 undefined，
    // 由后端按父任务下发的 generationLogId/inputs/outputs 兜底展示。
    assert.equal(pickQueueDetailLog([ok], { runtimeTaskId: "parent-621f", jobStatus: "succeeded" }), undefined);
});

test("输入四项实测结构：③缺 url/mimeType 仍判图、④尾帧 role=motion_reference 仍判图", () => {
    const mediaUrlFor = (sk: string) => `/media/${encodeURIComponent(sk)}`;
    const refs = [
        { label: "<Picture 1>", role: "scene", type: "image", mediaType: "image", mimeType: "image/png", storageKey: "image:4c123390-3ec7-46a4-8f3e-b8bc91190657", url: "/media/image%3A4c123390", name: "<Picture 1>" },
        { label: "<Picture 2>", role: "character_identity", type: "image", mediaType: "image", mimeType: "image/png", storageKey: "image:4d78fc18-bb2f-4f40-9be5-4f357c4cfe26", url: "/media/image%3A4d78fc18", name: "<Picture 2>" },
        // 真实日志第③项：storageKey 在、url/mimeType 缺失（次角色共享绑定 pb-CHAR_…）
        { label: "<Picture 3>", role: "character_identity", type: "image", mediaType: "image", storageKey: "image:65c74ef4-683d-4495-a7e1-c8e8721db79b", name: "<Picture 3>" },
        // 真实日志第④项：runtime 尾帧拼接，无 mimeType/mediaType，role 是用途不是类型
        { name: "Clip 2 尾帧参考", type: "image", role: "motion_reference", storageKey: "image:619ce7d6-0155-4bc1-b4d3-95b42fc7a764", url: "/media/image%3A619ce7d6" },
    ];
    const inputs = normalizeQueueDetailInputs(refs, mediaUrlFor);
    assert.equal(inputs.length, 4);
    assert.deepEqual(inputs.map(i => i.isImage), [true, true, true, true]);
    assert.deepEqual(inputs.map(i => i.ambiguous), [false, false, false, false]);
    assert.equal(inputs[2].url, "/media/image%3A65c74ef4-683d-4495-a7e1-c8e8721db79b");
    assert.equal(inputs[3].label, "Clip 2 尾帧参考");
});

test("输入判定：旧口径只看 mimeType/role 时③④必漏判（回归锚点）", () => {
    const oldPage = (inp: { mimeType: string; role: string; storageKey: string }) =>
        inp.mimeType.startsWith("image/") || inp.role === "image" || /\.(png|jpe?g|webp|gif|bmp)$/i.test(inp.storageKey);
    // 归一化前的展示字段（role 已被用途覆盖、无 mimeType）：③④旧口径为假、新判定为真
    assert.equal(oldPage({ mimeType: "", role: "character_identity", storageKey: "image:65c74ef4" }), false);
    assert.equal(queueDetailInputIsImage({ type: "image", mediaType: "image", storageKey: "image:65c74ef4" }), true);
    assert.equal(oldPage({ mimeType: "", role: "motion_reference", storageKey: "image:619ce7d6" }), false);
    assert.equal(queueDetailInputIsImage({ type: "image", storageKey: "image:619ce7d6" }), true);
});

test("输入判定：视频/音频不冒充图片；只有 storageKey 前缀时靠前缀兜底；全缺字段标 ambiguous", () => {
    assert.equal(queueDetailInputIsImage({ mimeType: "video/mp4", type: "image", storageKey: "video:x" }), false);
    assert.equal(queueDetailInputIsImage({ type: "video", storageKey: "video:x" }), false);
    assert.equal(queueDetailInputIsImage({ storageKey: "image:only-key" }), true);
    assert.equal(queueDetailInputIsImage({ storageKey: "video:only-key" }), false);
    const inputs = normalizeQueueDetailInputs(
        [{ label: "无类型项", storageKey: "blob:unknown", url: "/media/blob%3Aunknown" }],
        (sk) => `/media/${encodeURIComponent(sk)}`,
    );
    assert.equal(inputs[0].isImage, false);
    assert.equal(inputs[0].ambiguous, true);
});

test("only failed receipt errors are shown as current and exact old log does not get replaced by latest",()=>{
    assert.equal(queueDetailCurrentError({status:"queued",error:"last failure"}),"");
    assert.equal(queueDetailCurrentError({status:"running",exactLogError:"previous error"}),"");
    assert.equal(queueDetailCurrentError({status:"failed",error:"",exactLogError:"full engine error"}),"full engine error");
    const logs=[{id:"new",runtimeTaskId:"t2",status:"failed"},{id:"old",runtimeTaskId:"t1",status:"failed"}];
    assert.equal(pickQueueDetailLog(logs,{logId:"old",jobStatus:"failed"})?.id,"old");
    assert.equal(pickQueueDetailLog(logs,{logId:"missing",runtimeTaskId:"t2",jobStatus:"failed"}),undefined);
    assert.equal(pickQueueDetailLog(logs,{logId:"old",jobStatus:"succeeded"}),undefined);
});
