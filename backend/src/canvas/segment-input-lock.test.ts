import assert from "node:assert/strict";
import test from "node:test";
import { applyCanvasProjectOperations } from "./project-ops.js";
import {
    LOCKED_SEGMENT_INPUT_FIELDS,
    enforceSegmentLockOnPatch,
    protectLockedSegmentsInReplacement,
} from "./segment-input-lock.js";

function h3Project(segmentOverrides: Record<string, unknown> = {}) {
    const segment = {
        id: "clip-1",
        title: "第一段",
        prompt: "原始提示词",
        taskMode: "ref2va",
        modelName: "nanfeng",
        duration: 8,
        referenceBindings: [{ id: "ref-1", storageKey: "image:a", enabled: true }],
        h3CharacterGroups: { g1: { outfits: [] } },
        storyboardShots: [{ id: "shot-1", duration: 4 }],
        status: "success",
        resultStorageKey: "video:old.mp4",
        results: [{ storageKey: "video:old.mp4" }],
        runtimeTaskId: "task-old",
        inputOutdated: false,
        ...segmentOverrides,
    };
    const node = {
        id: "h3-node",
        type: "minimax-h3:video",
        title: "H3",
        position: { x: 0, y: 0 },
        metadata: { segments: [segment] },
    };
    const project = { id: "canvas-1", nodes: [node], connections: [] } as Record<string, any>;
    return { project, node, segment: node.metadata.segments[0] as Record<string, any> };
}

function segmentOf(project: Record<string, any>) {
    return project.nodes[0].metadata.segments[0] as Record<string, any>;
}

test("LOCKED 字段集合覆盖决定输入哈希的核心字段", () => {
    for (const key of ["prompt", "referenceBindings", "h3CharacterGroups", "storyboardShots", "taskMode", "modelName", "duration", "aspectRatio", "seed", "productionClipProjection"]) {
        assert.ok(LOCKED_SEGMENT_INPUT_FIELDS.includes(key), `缺少 ${key}`);
    }
});

test("未锁定段：普通 patch 原样保留；加锁时清除历史脏标", () => {
    const patch: Record<string, any> = { prompt: "新提示词", inputOutdated: true };
    const r1 = enforceSegmentLockOnPatch({ inputLocked: false }, patch);
    assert.equal(r1.locked, false);
    assert.equal(patch.prompt, "新提示词");
    assert.equal(patch.inputOutdated, true);

    const lockPatch: Record<string, any> = { inputLocked: true };
    enforceSegmentLockOnPatch({ inputOutdated: true }, lockPatch);
    assert.equal(lockPatch.inputOutdated, false, "加锁即确认基线，脏标应被清除");
});

test("锁定段：系统全字段投影只能写运行态，输入与脏标被剥离", () => {
    const existing = { inputLocked: true, prompt: "原始提示词" };
    const patch: Record<string, any> = {
        prompt: "后台同步改写的提示词",
        title: "被改标题",
        taskMode: "i2v",
        modelName: "other-model",
        referenceBindings: [{ id: "ref-2", storageKey: "image:b" }],
        h3CharacterGroups: { g2: {} },
        storyboardShots: [],
        inputOutdated: true,
        // 运行态/产物字段必须保留
        status: "running",
        runtimeTaskId: "task-new",
        resultStorageKey: "video:new.mp4",
        results: [{ storageKey: "video:new.mp4" }],
    };
    const result = enforceSegmentLockOnPatch(existing, patch);
    assert.equal(result.locked, true);
    for (const key of ["prompt", "title", "taskMode", "modelName", "referenceBindings", "h3CharacterGroups", "storyboardShots", "inputOutdated"]) {
        assert.equal(key in patch, false, `${key} 应被剥离`);
    }
    assert.equal(patch.status, "running");
    assert.equal(patch.runtimeTaskId, "task-new");
    assert.equal(patch.resultStorageKey, "video:new.mp4");
});

test("锁定段：patchDelete 不能删除输入字段，但可删运行字段", () => {
    const patchDelete = ["prompt", "referenceBindings", "runtimeTaskId"];
    enforceSegmentLockOnPatch({ inputLocked: true }, {}, patchDelete);
    assert.deepEqual(patchDelete, ["runtimeTaskId"]);
});

test("锁定段：显式解锁 op 放行输入修改", () => {
    const patch: Record<string, any> = { inputLocked: false, prompt: "我要手动改" };
    const result = enforceSegmentLockOnPatch({ inputLocked: true }, patch);
    assert.equal(result.unlocked, true);
    assert.equal(patch.prompt, "我要手动改");
    assert.equal(patch.inputLocked, false);
});

test("整段替换保护：锁定段输入用旧值覆盖，运行态以新段为准；显式解锁放行", () => {
    const oldSeg = { id: "c1", inputLocked: true, prompt: "旧提示词", referenceBindings: [{ id: "r1" }], status: "success" };
    const incoming = { id: "c1", prompt: "投影新提示词", referenceBindings: [], status: "running", runtimeTaskId: "t9" };
    protectLockedSegmentsInReplacement([oldSeg], [incoming]);
    assert.equal(incoming.prompt, "旧提示词");
    assert.deepEqual(incoming.referenceBindings, [{ id: "r1" }]);
    assert.equal(incoming.status, "running", "运行态字段保留 incoming");
    assert.equal(incoming.runtimeTaskId, "t9");
    assert.equal(incoming.inputOutdated, false);

    const unlockIncoming = { id: "c1", inputLocked: false, prompt: "解锁后可改" };
    protectLockedSegmentsInReplacement([oldSeg], [unlockIncoming]);
    assert.equal(unlockIncoming.prompt, "解锁后可改");
});

test("集成：锁定段上的同步投影/对账/任务回写都不能改输入或标脏", () => {
    const { project } = h3Project({ inputLocked: true, inputOutdated: false });

    // 1) production:scripts 风格的全字段投影 + 标脏
    applyCanvasProjectOperations(project, [{
        type: "update_h3_segment", nodeId: "h3-node", segmentId: "clip-1",
        patch: {
            prompt: "同步后的新提示词", title: "新标题", taskMode: "i2v", modelName: "m2",
            referenceBindings: [{ id: "x", storageKey: "image:z" }],
            h3CharacterGroups: { x: {} }, storyboardShots: [], duration: 12,
            inputOutdated: true,
        },
    }]);
    let seg = segmentOf(project);
    assert.equal(seg.prompt, "原始提示词");
    assert.equal(seg.title, "第一段");
    assert.equal(seg.taskMode, "ref2va");
    assert.equal(seg.modelName, "nanfeng");
    assert.equal(seg.duration, 8);
    assert.equal(seg.referenceBindings[0].storageKey, "image:a");
    assert.equal(seg.inputOutdated, false);

    // 2) 编辑后对账的纯标脏 op
    applyCanvasProjectOperations(project, [{
        type: "update_h3_segment", nodeId: "h3-node", segmentId: "clip-1",
        patch: { inputOutdated: true },
    }]);
    assert.equal(segmentOf(project).inputOutdated, false);

    // 3) 任务终态回写：产物/状态可写，脏标被剥离
    applyCanvasProjectOperations(project, [{
        type: "update_h3_segment", nodeId: "h3-node", segmentId: "clip-1",
        patch: { status: "success", runtimeTaskId: "task-final", resultStorageKey: "video:final.mp4", inputOutdated: true },
    }]);
    seg = segmentOf(project);
    assert.equal(seg.status, "success");
    assert.equal(seg.runtimeTaskId, "task-final");
    assert.equal(seg.resultStorageKey, "video:final.mp4");
    assert.equal(seg.inputOutdated, false);
});

test("集成：解锁后输入修改立即生效；未锁定段标脏行为不变", () => {
    const locked = h3Project({ inputLocked: true });
    applyCanvasProjectOperations(locked.project, [{
        type: "update_h3_segment", nodeId: "h3-node", segmentId: "clip-1",
        patch: { inputLocked: false, prompt: "解锁后的新提示词" },
    }]);
    const seg = segmentOf(locked.project);
    assert.equal(seg.inputLocked, false);
    assert.equal(seg.prompt, "解锁后的新提示词");

    const normal = h3Project({ inputLocked: false });
    applyCanvasProjectOperations(normal.project, [{
        type: "update_h3_segment", nodeId: "h3-node", segmentId: "clip-1",
        patch: { inputOutdated: true },
    }]);
    assert.equal(segmentOf(normal.project).inputOutdated, true);
});

test("集成：update_node 整段替换不能覆盖锁定段输入", () => {
    const { project } = h3Project({ inputLocked: true });
    const replacement = { ...segmentOf(project), prompt: "整段替换的新提示词", inputOutdated: true };
    applyCanvasProjectOperations(project, [{
        type: "update_node", id: "h3-node",
        metadata: { segments: [replacement] },
    }]);
    const seg = segmentOf(project);
    assert.equal(seg.prompt, "原始提示词");
    assert.equal(seg.inputOutdated, false);
    assert.equal(seg.inputLocked, true);
});

test("集成：replace_h3_segments 投影不能覆盖锁定段，省略的锁/归档控制位被继承", () => {
    const { project } = h3Project({ inputLocked: true, archived: true, archivedAt: "2027-01-01T13:00:00.000Z" });
    // 投影/重排风格：只带 id + 新输入，干净快照不含 inputLocked/archived
    applyCanvasProjectOperations(project, [{
        type: "replace_h3_segments", nodeId: "h3-node",
        segments: [{ id: "clip-1", prompt: "replace 投影新提示词", title: "replace 新标题", inputOutdated: true }],
    }]);
    const seg = segmentOf(project);
    assert.equal(seg.prompt, "原始提示词", "replace 通道锁定段 prompt 必须被保护");
    assert.equal(seg.title, "第一段");
    assert.equal(seg.inputOutdated, false);
    assert.equal(seg.inputLocked, true, "省略的锁位必须延续");
    assert.equal(seg.archived, true, "省略的归档位必须继承");
    assert.equal(seg.archivedAt, "2027-01-01T13:00:00.000Z");
});

test("集成：归档段即使未锁定也保留创作输入", () => {
    const { project } = h3Project({ inputLocked: false, archived: true });
    applyCanvasProjectOperations(project, [{
        type: "replace_h3_segments", nodeId: "h3-node",
        segments: [{ id: "clip-1", prompt: "普通投影更新" }],
    }]);
    const seg = segmentOf(project);
    assert.equal(seg.prompt, "原始提示词", "归档段输入禁止更新");
    assert.equal(seg.archived, true, "归档态不被投影重置");
});

test("集成：update_node 干净整段省略控制位时继承锁与归档，输入仍受保护", () => {
    const { project } = h3Project({ inputLocked: true, archived: true });
    // 后台构造的干净段：显式列出创作字段，但不带 inputLocked/archived
    const clean = {
        id: "clip-1", title: "第一段", prompt: "干净快照提示词", taskMode: "ref2va",
        referenceBindings: [{ id: "ref-1", storageKey: "image:a", enabled: true }],
        h3CharacterGroups: { g1: { outfits: [] } },
        storyboardShots: [{ id: "shot-1", duration: 4 }],
    };
    applyCanvasProjectOperations(project, [{
        type: "update_node", id: "h3-node", metadata: { segments: [clean] },
    }]);
    const seg = segmentOf(project);
    assert.equal(seg.prompt, "原始提示词", "锁定段创作输入仍以旧值为准");
    assert.equal(seg.inputLocked, true);
    assert.equal(seg.archived, true);
});

test("archived clip rejects direct authoring and mixed restore, retains current selection, allows history append", async()=>{
    const {project}=h3Project({archived:true,inputOutdated:true});
    const {prepareClientCanvasOperation}=await import("./operation-authority.js");
    const op=(patch:Record<string,unknown>)=>({type:"update_h3_segment",nodeId:"h3-node",segmentId:"clip-1",patch});
    assert.throws(()=>prepareClientCanvasOperation(project,op({prompt:"new"})),/段已归档/);
    assert.throws(()=>prepareClientCanvasOperation(project,op({archived:false,prompt:"new"})),/段已归档/);
    applyCanvasProjectOperations(project,[op({prompt:"new",resultStorageKey:"video:new",inputOutdated:false,results:[{storageKey:"video:old.mp4"},{storageKey:"video:new"}]})]);
    assert.equal(segmentOf(project).prompt,"原始提示词");
    assert.equal(segmentOf(project).resultStorageKey,"video:old.mp4");
    assert.equal(segmentOf(project).inputOutdated,true);
    assert.equal(segmentOf(project).results.length,2);
    assert.throws(()=>applyCanvasProjectOperations(project,[{type:"delete_h3_segment",nodeId:"h3-node",segmentId:"clip-1"}]),/段已归档/);
    const restore=op({archived:false});
    prepareClientCanvasOperation(project,restore);applyCanvasProjectOperations(project,[restore]);
    applyCanvasProjectOperations(project,[op({prompt:"unarchived"})]);
    assert.equal(segmentOf(project).prompt,"unarchived");
});

test("H3 planner refuses explicit archived target and skips archived independent members",async()=>{
    const {project,node}=h3Project({archived:true,result:undefined});
    node.metadata.segments.push({...node.metadata.segments[0],id:"clip-2",archived:false} as any);
    const {H3RunPlanner}=await import("./h3-run-planner.js");
    const planner=new H3RunPlanner({settings:{get:()=>({})}} as never);
    assert.throws(()=>planner.planNode(project.nodes[0],{projectId:"canvas-1",segmentId:"clip-1"}),/段已归档/);
    assert.deepEqual(planner.planNode(project.nodes[0],{projectId:"canvas-1",runFromCurrent:true}).map(p=>p.segmentId),["clip-2"]);
});
