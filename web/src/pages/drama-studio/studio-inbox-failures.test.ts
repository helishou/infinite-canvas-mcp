import test from "node:test";
import assert from "node:assert/strict";
import { classifyFailureKind, deriveInboxFailureItems, deriveInboxSegmentFailureItems, groupInboxFailures, inboxBulkRetryableCount, inboxClipKey, inboxSegmentFailureKey, resolveInboxSegmentFocus, reasonClassOf, type InboxActiveRefMap, type InboxEpisode, type InboxLog, type StudioInboxItem } from "./studio-inbox-failures";

const episode = (over: Partial<InboxEpisode> = {}): InboxEpisode => ({
    id: "ep1", no: 1, title: "第一集", canvasId: "canvas1", error: null,
    jobs: { failed: 2, succeeded: 0, running: 0 }, ...over,
});

const log = (over: Partial<InboxLog>): InboxLog => ({
    id: "log", projectId: "canvas1", platform: "canvas-image", status: "failed", ...over,
});

test("classifyFailureKind：真实 platform + segment_id 区分参考图/段视频/其余", () => {
    assert.equal(classifyFailureKind(log({ platform: "canvas-image" })), "cast_failed");
    assert.equal(classifyFailureKind(log({ platform: "comfyui", segmentId: "shot-01" })), "segment_failed");
    assert.equal(classifyFailureKind(log({ platform: "local", segmentId: "clip-3" })), "segment_failed");
    assert.equal(classifyFailureKind(log({ platform: "selected-video-model", segmentId: "clip-1" })), "segment_failed");
    // 视频平台但没有段 id → 不是「剧情段」失败，不伪造 segment_failed
    assert.equal(classifyFailureKind(log({ platform: "comfyui", segmentId: "" })), "episode_error");
    // 图片平台的 i2v taskMode 不改变分类（taskMode 只是出图模式，不是失败分类）
    assert.equal(classifyFailureKind(log({ platform: "canvas-image", segmentId: "" })), "cast_failed");
    // 段提示词撰写（canvas-text + 段归属）失败按段定位 segment_failed；无段归属的文本失败仍是整集错误。
    assert.equal(classifyFailureKind(log({ platform: "canvas-text", segmentId: "seg" })), "segment_failed");
    assert.equal(classifyFailureKind(log({ platform: "canvas-text", segmentId: "" })), "episode_error");
    assert.equal(classifyFailureKind(log({ platform: "workflow" })), "episode_error");
});

const failureItem = (over: Partial<StudioInboxItem>): StudioInboxItem => ({
    id: "f", kind: "job_failed", severity: "error", title: "剧目 · 改编拆镜失败",
    detail: "HTTP 404 GET /ep: 分集不存在", ...over,
});

test("groupInboxFailures：同一根因（分集不存在）折叠，不同根因逐条拆卡，不 join 成一大段", () => {
    const items = [
        failureItem({ id: "a", detail: "HTTP 404 GET /episode-aaaa1111: 分集不存在" }),
        failureItem({ id: "b", detail: "HTTP 404 GET /episode-bbbb2222: 分集不存在" }),
        failureItem({ id: "c", detail: "HTTP 400 POST /sync-clips: 制作稿未绑定画布" }),
        failureItem({ id: "d", kind: "cast_failed", detail: "GPT Image 请求失败" }),
    ];
    const groups = groupInboxFailures(items);
    assert.equal(groups.length, 3, "两条分集不存在同因折叠为一张，其余各一张");
    assert.equal(groups[0].items.length, 2);
    assert.match(groups[0].title, /2 个已删除分集/);
    assert.deepEqual(groups[0].items.map((i) => i.id), ["a", "b"], "逐项 chip 仍可分别定位");
    assert.notEqual(reasonClassOf(items[0].detail), items[0].detail, "分组键已剥掉易变 ID");
    assert.ok(groups.every((g) => !g.reason!.includes("；")), "卡片原因不能是拼接串");
});

test("尾帧链断裂与 ComfyUI 故障归一：整组用统一可读原因，不再拿某个 clip id 当整组原因", () => {
    const chain = [
        failureItem({ id: "a", kind: "segment_failed", detail: "Clip clip-aaa 的上一段尚未成功收片，无法截取最新尾帧" }),
        failureItem({ id: "b", kind: "segment_failed", detail: "ComfyUI WebSocket 连接出错", episodeId: "ep1" }),
        failureItem({ id: "c", kind: "segment_failed", detail: "查询 ComfyUI 任务状态失败：http://127.0.0.1:8188/history/x（TypeError: fetch failed）" }),
    ];
    assert.equal(reasonClassOf(chain[0].detail), "TAIL_CHAIN_BROKEN");
    assert.equal(reasonClassOf(chain[1].detail), "COMFYUI_UNAVAILABLE");
    assert.equal(reasonClassOf(chain[2].detail), "COMFYUI_UNAVAILABLE");
    const groups = groupInboxFailures(chain);
    assert.equal(groups.length, 2, "两条 ComfyUI 故障折叠，尾帧链单独一类");
    const comfy = groups.find((g) => g.key.includes("COMFYUI_UNAVAILABLE"))!;
    assert.equal(comfy.items.length, 2);
    assert.match(comfy.reason!, /ComfyUI/);
    assert.ok(!comfy.reason!.includes("clip-"), "组原因不带某个具体段 id，避免和 chips 张冠李戴");
    const tail = groups.find((g) => g.key.includes("TAIL_CHAIN_BROKEN"))!;
    assert.match(tail.reason!, /尾帧链/);
});

test("groupInboxFailures：同因折叠、job_failed 归 episode_error、类别排序对齐影策", () => {
    const groups = groupInboxFailures([
        failureItem({ id: "a", detail: "same" }),
        failureItem({ id: "b", detail: "same", kind: "episode_error" }),
        failureItem({ id: "c", detail: "other", kind: "segment_failed", episodeId: "ep", segmentId: "s1" }),
    ]);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].kind, "episode_error");
    assert.equal(groups[0].items.length, 2);
    assert.match(groups[0].title, /2 项改编拆镜失败/);
    assert.equal(groups[1].kind, "segment_failed");
    assert.equal(groups[1].segmentId, "s1");
});

test("deriveInboxFailureItems：同集参考图失败 + 段视频失败拆成两类，带真实定位字段", () => {
    const logs: InboxLog[] = [
        log({ id: "img-1", platform: "canvas-image", nodeId: "config-smart-char", segmentId: "", error: "GPT Image 请求失败（HTTP 503）", finishedAt: "2026-11-19T10:00:00Z" }),
        log({ id: "seg-1", platform: "comfyui", nodeId: "video-abc", segmentId: "shot-01", error: "ComfyUI 未启动\n[h3-run] taskMode=r2v", finishedAt: "2026-11-19T10:01:00Z" }),
    ];
    const items = deriveInboxFailureItems([episode()], logs);
    assert.equal(items.length, 2);
    const cast = items.find((i) => i.kind === "cast_failed")!;
    const seg = items.find((i) => i.kind === "segment_failed")!;
    assert.ok(cast, "应有 cast_failed");
    assert.ok(seg, "应有 segment_failed");
    assert.equal(cast.nodeId, "config-smart-char");
    assert.equal(cast.episodeId, "ep1");
    assert.match(cast.detail, /GPT Image/);
    assert.equal(seg.segmentId, "shot-01");
    assert.equal(seg.nodeId, "video-abc");
    assert.match(seg.detail, /h3-run/);
});

test("已恢复的目标（后续同目标成功）不再当失败项", () => {
    const logs: InboxLog[] = [
        log({ id: "old-fail", platform: "canvas-image", nodeId: "config-char", error: "fetch failed", finishedAt: "2026-11-19T10:00:00Z" }),
        log({ id: "new-ok", platform: "canvas-image", nodeId: "config-char", status: "success", error: "", finishedAt: "2026-11-19T10:05:00Z" }),
    ];
    const items = deriveInboxFailureItems([episode({ jobs: { failed: 1, succeeded: 1, running: 0 } })], logs);
    // 逐目标最新一条是成功 → 没有 cast_failed；仅保留历史兼容的归并卡片
    assert.equal(items.filter((i) => i.kind === "cast_failed").length, 0);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "episode_error");
});

test("无法归类的失败（文本/未知平台）保持 episode_error，不伪造空分类", () => {
    const logs: InboxLog[] = [
        log({ id: "txt", platform: "canvas-text", nodeId: "n1", error: "分镜脚本解析失败", finishedAt: "2026-11-19T10:00:00Z" }),
    ];
    const items = deriveInboxFailureItems([episode()], logs);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "episode_error");
    assert.match(items[0].detail, /分镜脚本解析失败/);
});

test("段提示词撰写失败（canvas-text + 段归属）进待处理页并按段定位，与段卡同源", () => {
    const logs: InboxLog[] = [
        log({ id: "pw-fail", platform: "canvas-text", segmentId: "E01-SEG01", error: "local is not ready; switch or start it", finishedAt: "2026-11-19T10:00:00Z" }),
    ];
    const items = deriveInboxFailureItems([episode()], logs);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "segment_failed");
    assert.equal(items[0].segmentId, "E01-SEG01");
    assert.match(items[0].title, /提示词撰写失败/);
    assert.match(items[0].detail, /local is not ready/);
});

test("真实库样本形态（取自 ~/.infinite-canvas/runtime.sqlite）落入正确分类", () => {
    const logs: InboxLog[] = [
        // canvas-image failed，node_id=image-…，segment_id 为空，错误 GPT Image
        log({ id: "real-img", platform: "canvas-image", nodeId: "image-eca653be-c5c4-43b0-a905-b3f54ec97634", segmentId: "", error: "GPT Image 请求失败（HTTP 405）：Method Not Allowed", finishedAt: "2026-11-18T09:22:00Z" }),
        // comfyui failed，node_id=video-…，segment_id=shot-01，错误带 [h3-run]
        log({ id: "real-seg", platform: "comfyui", nodeId: "video-73a6cac3-46de-41c2-86f5-ee361490b186", segmentId: "shot-01", error: "ComfyUI 未启动，请先启动 ComfyUI（http://127.0.0.1:8188）\n[h3-run] taskMode=r2v", finishedAt: "2026-11-18T09:25:00Z" }),
    ];
    const items = deriveInboxFailureItems([episode({ no: 3, title: "第三集" })], logs);
    assert.deepEqual(
        items.map((i) => i.kind).sort(),
        ["cast_failed", "segment_failed"],
    );
    const seg = items.find((i) => i.kind === "segment_failed")!;
    assert.equal(seg.segmentId, "shot-01");
    assert.match(seg.title, /第 3 集/);
});


test("孤儿失败节点：已被新资产体系取代、不再被引用的参考图失败被过滤", () => {
    const logs: InboxLog[] = [
        // 旧 image-canvas 节点失败，但该节点不在当前链路引用集合里
        log({ id: "old-img", platform: "canvas-image", nodeId: "image-canvas-OLD", error: "gpt-image-2.6-1k 不支持 0 张参考图", finishedAt: "2026-11-20T10:00:00Z" }),
        // 当前在用的资产节点失败，应保留
        log({ id: "cur-img", platform: "canvas-image", nodeId: "production-entity-NEW", error: "引擎不可用 fetch failed", finishedAt: "2026-11-23T10:00:00Z" }),
    ];
    const active: InboxActiveRefMap = new Map([
        ["ep1", { nodes: new Set(["production-entity-NEW"]), segments: new Set(["clip-1"]) }],
    ]);
    const items = deriveInboxFailureItems([episode()], logs, active);
    const casts = items.filter((i) => i.kind === "cast_failed");
    assert.equal(casts.length, 1, "只保留仍被引用的参考图失败");
    assert.equal(casts[0].nodeId, "production-entity-NEW");
});

test("孤儿段失败：不在当前段集合里的 segment_failed 被过滤", () => {
    const logs: InboxLog[] = [
        log({ id: "old-seg", platform: "comfyui", nodeId: "video-old", segmentId: "shot-OLD", error: "旧段失败", finishedAt: "2026-11-20T10:00:00Z" }),
        log({ id: "cur-seg", platform: "comfyui", nodeId: "video-new", segmentId: "clip-1", error: "当前段失败", finishedAt: "2026-11-23T10:00:00Z" }),
    ];
    const active: InboxActiveRefMap = new Map([
        ["ep1", { nodes: new Set(), segments: new Set(["clip-1"]) }],
    ]);
    const items = deriveInboxFailureItems([episode()], logs, active);
    const segs = items.filter((i) => i.kind === "segment_failed");
    assert.equal(segs.length, 1);
    assert.equal(segs[0].segmentId, "clip-1");
});

test("未提供引用集合时不改变原有行为（向后兼容）", () => {
    const logs: InboxLog[] = [
        log({ id: "img", platform: "canvas-image", nodeId: "any-node", error: "失败", finishedAt: "2026-11-20T10:00:00Z" }),
    ];
    const items = deriveInboxFailureItems([episode()], logs);
    assert.equal(items.filter((i) => i.kind === "cast_failed").length, 1);
});

test("某集无 production 数据（Map 无该 key）时不过滤，避免误杀未加载集的真实失败", () => {
    const logs: InboxLog[] = [
        log({ id: "img", platform: "canvas-image", nodeId: "node-x", error: "失败", finishedAt: "2026-11-20T10:00:00Z" }),
    ];
    const active: InboxActiveRefMap = new Map([["ep2", { nodes: new Set(), segments: new Set() }]]);
    const items = deriveInboxFailureItems([episode()], logs, active);
    assert.equal(items.filter((i) => i.kind === "cast_failed").length, 1, "ep1 不在 Map 中，不过滤");
});

test("段视频失败态无需 generation_logs 也进待处理，且不带原因不编造", () => {
    const states = new Map([
        ["ep1", [
            { segmentId: "clip-11", status: "failed", error: "所选视频模型的工作流没有映射全部图片参考（收到 4 个，映射 2 个）" },
            { segmentId: "clip-12", status: "error", error: "H3 返回 429" },
            { segmentId: "clip-13", status: "failed", error: "" },
            { segmentId: "clip-14", status: "running", error: "旧失败残留" },
        ]],
    ]);
    const items = deriveInboxSegmentFailureItems([episode()], states);
    assert.deepEqual(items.map((item) => item.segmentId), ["clip-11", "clip-12"]);
    assert.equal(items[0].kind, "segment_failed");
    assert.match(items[0].detail, /映射全部图片参考/);
});

test("日志派生失败与真作业失败分开计数：5 条预设下线日志单列不可重试组，不冒充改编拆镜失败", () => {
    // 复刻第4集实证：5 条 canvas-video、无段归属、错误同为「预设已下线」的日志 → episode_error×5（logOnly）。
    const presetLogs: InboxLog[] = [1, 2, 3, 4, 5].map((n) => log({
        id: `preset-${n}`, platform: "canvas-video", nodeId: `video-ep4clip${n}-fix`, segmentId: "",
        error: "本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型", finishedAt: `2026-12-12T02:2${n}:00Z`,
    }));
    const logItems = deriveInboxFailureItems([episode({ no: 4 })], presetLogs);
    assert.equal(logItems.length, 5);
    assert.ok(logItems.every((i) => i.logOnly && i.kind === "episode_error" && !i.jobId), "日志项无 jobId 且标 logOnly");
    // 同因真作业失败（job_failed）必须与日志组分卡，计数集合不混算。
    const jobItem = failureItem({ id: "job-x", kind: "job_failed", jobId: "job-1", detail: "本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型" });
    const groups = groupInboxFailures([...logItems, jobItem]);
    const logGroup = groups.find((g) => g.items[0]?.logOnly)!;
    const jobGroup = groups.find((g) => !g.items[0]?.logOnly)!;
    assert.equal(logGroup.items.length, 5);
    assert.match(logGroup.title, /5 项历史生成日志失败（不可重试）/);
    assert.equal(jobGroup.items.length, 1);
    assert.doesNotMatch(jobGroup.title, /历史生成日志/);
});

test("孤儿 episode_error 日志：第4集5条历史预设下线日志在提供 active 引用时被过滤，不进待处理", () => {
    // 复刻真实字段：canvas-video、无 segment_id、nodeId 为历史视频节点且不在 active nodes、带 activeRefMap。
    const presetLogs: InboxLog[] = [
        "76fdd1e5-9618-4bda-a975-86a5e6a668f2", "c2f61898-d3f6-4e01-a2f0-1c82483ef1f1",
        "9d526bd8-5afd-44e5-ab8d-a6c7718fd7a8", "73aaa7a3-a1cf-4a6e-ac78-f513572a34a6", "3e0bf34b-73c4-4008-9c47-89a8145bb766",
    ].map((id, i) => log({
        id, platform: "canvas-video", nodeId: `video-ep4clip${[11, 9, 8, 7, 5][i]}-fix-20261212-v1`, segmentId: "",
        error: "本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型", finishedAt: `2026-12-12T02:2${i}:00Z`,
    }));
    const active: InboxActiveRefMap = new Map([
        ["ep1", { nodes: new Set(["production-entity-NEW"]), segments: new Set(["clip-1"]) }],
    ]);
    const items = deriveInboxFailureItems([episode({ no: 4 })], presetLogs, active);
    assert.equal(items.length, 0, "5 条孤儿历史日志全过滤，且不留兜底卡");
});

test("episode_error 日志派生项：nodeId 在 active 内仍保留；无 activeRefMap 时仍保留；两者皆空时被过滤", () => {
    const active: InboxActiveRefMap = new Map([
        ["ep1", { nodes: new Set(["video-current"]), segments: new Set(["clip-1"]) }],
    ]);
    const inChain = deriveInboxFailureItems([episode({ no: 4 })], [
        log({ id: "cur", platform: "canvas-video", nodeId: "video-current", segmentId: "", error: "执行引擎失败", finishedAt: "2026-12-12T03:00:00Z" }),
    ], active);
    assert.equal(inChain.length, 1);
    assert.equal(inChain[0].kind, "episode_error");
    assert.equal(inChain[0].logOnly, true);
    // 无 activeRefMap（未加载不误杀）：同结构孤儿日志仍保留
    const noActive = deriveInboxFailureItems([episode({ no: 4 })], [
        log({ id: "orphan", platform: "canvas-video", nodeId: "video-old", segmentId: "", error: "本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型", finishedAt: "2026-12-12T03:00:00Z" }),
    ]);
    assert.equal(noActive.length, 1);
    // nodeId 与 segmentId 皆空 + 提供了 active 引用：孤儿，过滤
    const bothEmpty = deriveInboxFailureItems([episode({ no: 4 })], [
        log({ id: "empty", platform: "workflow", nodeId: "", segmentId: "", error: "失败", finishedAt: "2026-12-12T03:00:00Z" }),
    ], active);
    assert.equal(bothEmpty.length, 0);
});

test("真作业失败兜底卡不被新过滤误伤：无逐目标日志时 episode_error 兜底仍显示", () => {
    const active: InboxActiveRefMap = new Map([
        ["ep1", { nodes: new Set(["video-current"]), segments: new Set(["clip-1"]) }],
    ]);
    const items = deriveInboxFailureItems([episode({ error: "改编拆镜失败" })], [], active);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "episode_error");
    assert.equal(items[0].id, "episode:ep1");
    assert.ok(!items[0].logOnly, "兜底卡是真作业失败口径，不标 logOnly");
});

test("historical prompt and video failures on one segment stay separate and neither is bulk retryable", () => {
    const base = { nodeId: "h3", segmentId: "clip", error: "timeout" };
    const currentRefs: InboxActiveRefMap = new Map([["ep1", {
        nodes: new Set(), segments: new Set(["script-segment"]),
        clips: new Map([[inboxClipKey("h3", "clip"), "script-segment"]]),
    }]]);
    const items = deriveInboxFailureItems([episode()], [
        log({ ...base, id: "hermes", platform: "canvas-text" }),
        log({ ...base, id: "comfy", platform: "comfyui" }),
    ], currentRefs);
    assert.deepEqual(items.map(i => i.segmentStep), ["prompt", "video"]);
    assert.equal(new Set(items.map(i => i.id)).size, 2);
    assert.equal(groupInboxFailures(items).length, 2);
    assert.ok(items.every(item => item.logOnly && !item.jobId));
    assert.equal(inboxBulkRetryableCount(items), 0);
    const projected = deriveInboxSegmentFailureItems([episode()], new Map([["ep1", [
        { segmentId: "script-segment", status: "failed", error: "video failed" },
    ]]]));
    assert.equal(inboxSegmentFailureKey(items[1]), inboxSegmentFailureKey(projected[0]));
    assert.notEqual(inboxSegmentFailureKey(items[0]), inboxSegmentFailureKey(projected[0]));
    const real = failureItem({ id: "real", jobId: "row-1", kind: "job_failed" });
    assert.equal(inboxBulkRetryableCount([...items, real, real]), 1);
    assert.equal(inboxBulkRetryableCount([...items, real], 0), 0, "authoritative zero overrides stale UI rows");
    assert.equal(inboxBulkRetryableCount(items, 1), 1, "a true server-side segment job also counts");
});

test("recovered text does not hide the same segment's distinct unresolved video failure", () => {
    const base = { nodeId: "n", segmentId: "s1" };
    const items = deriveInboxFailureItems([episode()], [
        log({ ...base, id: "old-text", platform: "canvas-text", finishedAt: "2026-12-13T07:01:00Z" }),
        log({ ...base, id: "video", platform: "comfyui", finishedAt: "2026-12-13T07:02:00Z" }),
        log({ ...base, id: "new-text", platform: "canvas-text", status: "success", finishedAt: "2026-12-13T07:03:00Z" }),
    ]);
    assert.deepEqual(items.map(item => [item.logId, item.segmentStep]), [["video", "video"]]);
});

test("historical navigation verifies the current episode, canvas and exact production or H3 segment identity", () => {
    const item = failureItem({ kind: "segment_failed", episodeId: "ep1", canvasId: "canvas1", nodeId: "h3-now", segmentId: "clip-2", segmentStep: "video", logOnly: true });
    const current = {
        episodeId: "ep1", canvasId: "canvas1",
        segments: [{ id: "script-1" }, { id: "script-2" }],
        clipGroups: [{ id: "script-1", nodeId: "h3-old", segmentId: "clip-2" }, { id: "script-2", nodeId: "h3-now", segmentId: "clip-2" }],
    };
    assert.deepEqual(resolveInboxSegmentFocus(item, current), { episodeId: "ep1", segmentId: "script-2", step: "video" });
    assert.deepEqual(resolveInboxSegmentFocus({ ...item, segmentId: "script-1", segmentStep: "prompt", nodeId: "text-task-node" }, current),
        { episodeId: "ep1", segmentId: "script-1", step: "prompt" });
    assert.equal(resolveInboxSegmentFocus({ ...item, nodeId: undefined }, current), null, "a reused Clip ID alone is ambiguous");
    assert.equal(resolveInboxSegmentFocus({ ...item, segmentId: "script-1" }, current), null, "same production ID but different H3 node");
    assert.equal(resolveInboxSegmentFocus({ ...item, segmentId: "deleted-segment" }, current), null);
    assert.equal(resolveInboxSegmentFocus(item, { ...current, segments: [{ id: "script-1" }] }), null);
    assert.equal(resolveInboxSegmentFocus(item, { ...current, canvasId: "new-canvas" }), null);
    assert.equal(resolveInboxSegmentFocus(item, { ...current, episodeId: "other-episode" }), null);
    assert.equal(resolveInboxSegmentFocus(item, { ...current, archived: true }), null);
});

test("an H3 binding does not turn an empty or recovered log into an aggregate failure", () => {
    const owner = episode({ jobs: { failed: 0, succeeded: 0, running: 0 } });
    const refs: InboxActiveRefMap = new Map([[owner.id, {
        nodes: new Set(), segments: new Set(["seg"]),
        clips: new Map([[inboxClipKey("h3", "clip"), "seg"]]),
    }]]);
    const failed = log({ platform: "comfyui", nodeId: "h3", segmentId: "clip", finishedAt: "2026-12-13T07:01:00Z" });
    assert.deepEqual(deriveInboxFailureItems([owner], [], refs), []);
    assert.equal(deriveInboxFailureItems([owner], [failed], refs)[0].currentSegmentId, "seg");
    for (const status of ["running", "success"]) {
        const newer = { ...failed, id: "newer", status, finishedAt: "2026-12-13T07:03:00Z" };
        assert.deepEqual(deriveInboxFailureItems([owner], [newer, failed], refs), []);
        const otherCanvas = { ...newer, projectId: "other-canvas" };
        assert.deepEqual(deriveInboxFailureItems([owner], [otherCanvas, failed], refs).map(item => item.logId), [failed.id]);
    }
});

test("episode diagnostics use only current targets, newest failure first, without a second error count", () => {
    const owner = episode({ jobs: undefined });
    const refs: InboxActiveRefMap = new Map([[owner.id, {
        nodes: new Set(["image"]), segments: new Set(["seg"]), clipBindingsPending: true,
    }]]);
    const items = deriveInboxFailureItems([owner], [
        log({ id: "image", nodeId: "image", finishedAt: "2026-12-13T07:00:00Z" }),
        log({ id: "prompt", platform: "canvas-text", nodeId: "text", segmentId: "seg", finishedAt: "2026-12-13T07:03:00Z" }),
        log({ id: "deleted", platform: "comfyui", nodeId: "h3", segmentId: "removed", finishedAt: "2026-12-13T07:04:00Z" }),
    ], refs);
    assert.deepEqual(items.map(item => [item.canvasId, item.logId]), [["canvas1", "prompt"], ["canvas1", "image"]]);
    assert.equal(inboxBulkRetryableCount(items), 0);
});

test("queue navigation matches a unique production segment inside the requested episode only", () => {
    const item = { episodeId: "ep2", segmentId: "s1", segmentStep: "prompt" } as const;
    const episode = { episodeId: "ep2", segments: [{ id: "s2" }, { id: "s1" }], clipGroups: [] };
    assert.deepEqual(resolveInboxSegmentFocus(item, episode), { episodeId: "ep2", segmentId: "s1", step: "prompt" });
    assert.equal(resolveInboxSegmentFocus(item, { ...episode, episodeId: "ep1" }), null);
    assert.equal(resolveInboxSegmentFocus(item, { ...episode, segments: [{ id: "s1" }, { id: "s1" }] }), null);
    assert.equal(resolveInboxSegmentFocus(item, { ...episode, segments: [{ id: "s2" }] }), null);
});

test("outdated decision count accepts exact selected current targets only", async()=> {
    const {countInboxChangedInputs}=await import("./studio-inbox-failures");
    const targets=new Set(["a","b","c","d","e"]);
    assert.equal(countInboxChangedInputs(targets,undefined),undefined);
    assert.equal(countInboxChangedInputs(targets,[
        {targetId:"a",storageKey:"video:a",inputOutdated:true},
        {targetId:"b",storageKey:"video:b",outputState:"outdated"},
        {targetId:"c",storageKey:"video:c",inputOutdated:true},
        {targetId:"c",storageKey:"video:c-duplicate",inputOutdated:true},
        {targetId:"d",storageKey:"",inputOutdated:true},
        {targetId:"e",storageKey:"video:e",outputState:"unverified"},
        {targetId:"removed",storageKey:"video:old",inputOutdated:true},
    ]),2);
});

test("an unresolved observation is a separate matter from a retryable execution", async()=> {
    const {inboxSectionOf}=await import("./studio-inbox-failures");
    const observations=groupInboxFailures([
        failureItem({id:"observer",kind:"segment_failed",detail:"查询 ComfyUI 任务状态失败",observationOnly:true,jobId:"A",retryBlocked:"原任务待核对"}),
        failureItem({id:"execute",kind:"segment_failed",detail:"查询 ComfyUI 任务状态失败",jobId:"B"}),
    ]);
    assert.equal(observations.length,2);
    assert.match(observations.find(g=>g.items[0].id==="observer")!.detail,/原任务状态待核对/);
    assert.equal(inboxSectionOf(observations[0]),"generation");
    assert.equal(inboxSectionOf({...observations[0],kind:"review",key:"changed:ep"}),"decision");
    assert.equal(inboxSectionOf({...observations[0],kind:"review",key:"quality:composition:ep"}),"review");
});
