import assert from "node:assert/strict";
import test from "node:test";

import { pluginMcp } from "./mcp.js";

function fixture(options: { segment?: Record<string, unknown>; tasks?: Record<string, unknown>; comfyError?: boolean; taskError?: boolean; comfyStatus?: Record<string, unknown> } = {}) {
    const segment: Record<string, unknown> = {
        id: "s1", title: "第一段", duration: 8, taskMode: "ref2va", status: "loading", progress: 0.4,
        prompt: "雨夜长街，灯笼高悬。雨夜长街行人稀少。",
        runtimeTaskId: "child-1", parentTaskId: "parent-1", resultStorageKey: "video:s1-old",
        modelName: "b25-49", referenceBindings: [], ...(options.segment || {}),
    };
    const project: any = { id: "project-1", revision: 7, nodes: [{ id: "h3-1", type: "minimax-h3:video", metadata: { segments: [segment] } }] };
    const taskRows: Record<string, any> = {
        "child-1": { id: "child-1", kind: "comfyui:minimax-h3", status: "running", progress: 0.4, projectId: "project-1", nodeId: "h3-1", segmentId: "s1", parentTaskId: "parent-1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z", input: {}, params: {} },
        "parent-1": { id: "parent-1", kind: "canvas-h3-run", status: "running", progress: 0.6, projectId: "project-1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:02:00.000Z", input: {}, params: {} },
        ...(options.tasks || {}),
    };
    const calls: any[] = [];
    const backend: any = {
        backendUrl: "http://backend.test",
        health: async () => ({ ok: true, protocolVersion: 1, node: "v22", pid: 4242 }),
        listTasks: async (opts: { status?: string }) => Object.values(taskRows).filter((task) => !opts?.status || task.status === opts.status),
        getTask: async (id: string) => {
            if (options.taskError) throw Object.assign(new Error("Backend GET /tasks failed: HTTP 503"), { status: 503, kind: "http" });
            const task = taskRows[id];
            if (!task) throw Object.assign(new Error("task not found"), { status: 404, code: "TASK_NOT_FOUND" });
            return { task, events: [] };
        },
        cancelTask: async (id: string) => {
            const task = taskRows[id];
            if (!task) throw new Error("task not found");
            return { ...task, status: "cancelled" };
        },
        reclaimTask: async (id: string) => taskRows[id],
        checkMcpCommandReceipt: async () => ({ ok: true, command: null }),
        getMcpCommandReceipt: async () => ({ ok: true, command: null }),
        prepareMcpCommand: async () => ({ status: "prepared" }),
        applyCanvasOperations: async (_projectId: string, operations: any[], expectedRevision?: number) => {
            calls.push({ operations, expectedRevision });
            for (const operation of operations) {
                if (operation.type === "update_h3_segment") {
                    const target = project.nodes[0].metadata.segments.find((item: any) => item.id === operation.segmentId);
                    if (operation.expectedFields) {
                        for (const [field, expected] of Object.entries(operation.expectedFields)) {
                            if (target[field] !== expected) throw Object.assign(new Error(`CAS 失败 ${field}`), { code: "STALE_EXPECTED_FIELD" });
                        }
                    }
                    Object.assign(target, operation.patch);
                }
            }
            project.revision += 1;
            return { project, revision: project.revision, operationResults: [] };
        },
        getCanvasProject: async () => project,
        getH3Defaults: async () => ({}),
        setH3Defaults: async (settings: Record<string, unknown>) => settings,
        resetH3Defaults: async () => undefined,
        listCanvasProjects: async () => [project],
    };
    const context: any = {
        backend,
        comfyUi: {
            status: async (query?: unknown) => {
                calls.push({ statusQuery: query });
                if (options.comfyError) throw Object.assign(new Error("Backend GET /comfy/status failed: HTTP 503"), { status: 503, kind: "http" });
                return { ok: true, connected: true, url: "http://127.0.0.1:8188", engine: "engine-1", engineConnected: true, ...options.comfyStatus };
            },
        },
        getCanvasProject: async () => project,
        getCanvasH3Context: async () => project,
        getCanvasNode: async () => project.nodes[0],
        getCanvasNodes: async () => project.nodes,
    };
    const handlers = pluginMcp.createHandler(context);
    return { project, segment, calls, backend, handlers, context };
}

test("h3_get_clip 顶层返回 revision/status/resultStorageKey/runtimeTaskId 与当前任务链", async () => {
    const { handlers } = fixture();
    const overview: any = await handlers.h3_get_clip!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1" });
    assert.equal(overview.revision, 7);
    assert.equal(overview.status, "loading");
    assert.equal(overview.resultStorageKey, "video:s1-old");
    assert.equal(overview.runtimeTaskId, "child-1");
    // 旧字段不删
    assert.equal(overview.segment.status, "loading");
    assert.equal(overview.segment.runtimeTaskId, "child-1");
    assert.equal(overview.segment.resultStorageKey, "video:s1-old");
    // 当前任务链：子任务 + 父任务 + 阶段/最后活动
    assert.equal(overview.task.id, "child-1");
    assert.equal(overview.task.progress, 0.4);
    assert.equal(overview.task.lastActivityAt, "2026-01-01T00:01:00.000Z");
    assert.equal(overview.parentTask.id, "parent-1");
    assert.deepEqual(overview.children.map((item: any) => item.id), ["child-1"]);
});

test("h3_get_clip 任务查询 503 时只回段身份并带 SERVICE_UNAVAILABLE 错误码", async () => {
    const { handlers } = fixture({ taskError: true });
    const overview: any = await handlers.h3_get_clip!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1" });
    assert.equal(overview.runtimeTaskId, "child-1");
    assert.equal(overview.taskError.code, "SERVICE_UNAVAILABLE");
    assert.equal(overview.taskError.status, 503);
    assert.equal(overview.task, undefined);
});

test("h3_status 一次返回 backend、engine/ComfyUI、队列与当前任务", async () => {
    const { handlers } = fixture();
    const status: any = await handlers.h3_status!({ projectId: "project-1", segmentId: "s1" });
    assert.equal(status.ready, true);
    assert.deepEqual(status.backend, { ok: true, protocolVersion: 1, node: "v22", pid: 4242, url: "http://backend.test" });
    assert.equal(status.engine.connected, true);
    assert.equal(status.engine.engine, "engine-1");
    assert.equal(status.queue.runningCount, 2);
    assert.equal(status.queue.queuedCount, 0);
    assert.equal(status.currentTask.id, "child-1");
    assert.equal(status.parentTask.id, "parent-1");
    assert.equal(status.errors, undefined);
});

test("h3_status 用 Clip 的实际身份查询 Tela 就绪，ComfyUI 离线仍保留独立诊断", async () => {
    const readiness = { ready: true, state: "on_demand", driver: "tela", model: "tela-preset" };
    const { handlers, calls } = fixture({
        segment: { productionClipProjection: { targetId: "formal-segment" } },
        comfyStatus: { connected: false, failedStage: "executor_probe", h3: readiness },
    });
    const status: any = await handlers.h3_status!({ projectId: "project-1", segmentId: "formal-segment" });
    assert.equal(status.ready, true);
    assert.deepEqual(status.readiness, readiness);
    assert.equal(status.executor.connected, false);
    assert.equal(status.executor.failedStage, "executor_probe");
    assert.deepEqual(calls[0].statusQuery, { h3: true, scope: { projectId: "project-1", nodeId: "h3-1", segmentId: "s1" } });
});

test("h3_status 不用在线 ComfyUI 或默认模型覆盖未就绪的实际目标", async () => {
    const { handlers } = fixture({ comfyStatus: { h3: { ready: false, state: "offline", driver: "tela" } } });
    const defaultStatus: any = await handlers.h3_status!({});
    assert.equal(defaultStatus.executor.connected, true);
    assert.equal(defaultStatus.ready, false);
    const invalid: any = await handlers.h3_status!({ projectId: "project-1", segmentId: "missing" });
    assert.equal(invalid.ready, false);
    assert.equal(invalid.errors.clipTask.code, "SERVICE_UNAVAILABLE");
});

test("h3_status 子项 503 返回结构化错误码而非空数据", async () => {
    const { handlers } = fixture({ comfyError: true });
    const status: any = await handlers.h3_status!({});
    assert.equal(status.errors.comfyui.code, "SERVICE_UNAVAILABLE");
    assert.equal(status.errors.comfyui.status, 503);
    assert.equal(status.backend.ok, true);
});

test("h3_patch_clip_text 唯一命中原子替换并回读校验", async () => {
    const f = fixture();
    const result: any = await f.handlers.h3_patch_clip_text!({
        projectId: "project-1", nodeId: "h3-1", segmentId: "s1",
        replacements: [{ oldText: "灯笼高悬", newText: "灯笼低垂" }],
        expectedRevision: 7, operationId: "patch-op-1",
    });
    assert.equal(result.applied, true);
    assert.equal(result.replacementCount, 1);
    assert.equal(f.segment.prompt, "雨夜长街，灯笼低垂。雨夜长街行人稀少。");
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].operations[0].expectedFields, { prompt: "雨夜长街，灯笼高悬。雨夜长街行人稀少。" });
    assert.equal(f.calls[0].expectedRevision, 7);
});

test("h3_patch_clip_text 0 命中与多命中整批拒写", async () => {
    const f = fixture();
    const zero: any = await f.handlers.h3_patch_clip_text!({
        projectId: "project-1", nodeId: "h3-1", segmentId: "s1",
        replacements: [{ oldText: "不存在的文本", newText: "x" }], operationId: "patch-op-zero",
    }).catch((error: any) => error);
    assert.equal(zero.code, "EDIT_TARGET_MISMATCH");
    assert.equal(zero.actualMatches, 0);
    const multi: any = await f.handlers.h3_patch_clip_text!({
        projectId: "project-1", nodeId: "h3-1", segmentId: "s1",
        replacements: [{ oldText: "雨夜长街", newText: "x" }], operationId: "patch-op-multi",
    }).catch((error: any) => error);
    assert.equal(multi.code, "EDIT_TARGET_MISMATCH");
    assert.equal(multi.actualMatches, 2);
    assert.equal(f.calls.length, 0);
    assert.equal(f.segment.prompt, "雨夜长街，灯笼高悬。雨夜长街行人稀少。");

    await assert.rejects(
        f.handlers.h3_patch_clip_text!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1", replacements: [{ oldText: "灯笼高悬", newText: "灯笼低垂" }], expectedRevision: 99, operationId: "patch-op-stale" }),
        (error: any) => error.code === "REVISION_CONFLICT",
    );
    assert.equal(f.calls.length, 0);
});

test("h3_patch_clip_text 直改熔断：正式 Clip 无放行被拒、显式放行标 direct_clip_edit、草稿不受影响", async () => {
    const formal = fixture({ segment: { productionClipProjection: { targetId: "seg-formal" } } });
    const blocked: any = await formal.handlers.h3_patch_clip_text!({
        projectId: "project-1", nodeId: "h3-1", segmentId: "s1",
        replacements: [{ oldText: "灯笼高悬", newText: "灯笼低垂" }], operationId: "patch-formal-blocked",
    }).catch((error: any) => error);
    assert.equal(blocked.code, "DIRECT_CLIP_EDIT_BLOCKED");
    assert.equal(blocked.suggestedAction?.tool, "production_edit");
    assert.equal(formal.calls.length, 0, "熔断拒绝须零写入");

    const allowed: any = await formal.handlers.h3_patch_clip_text!({
        projectId: "project-1", nodeId: "h3-1", segmentId: "s1",
        replacements: [{ oldText: "灯笼高悬", newText: "灯笼低垂" }],
        allowDirectClipEdit: true, reason: "用户明确要求直改该段临场台词",
        operationId: "patch-formal-allowed",
    });
    assert.equal(allowed.applied, true);
    assert.equal(allowed.source, "direct_clip_edit");
    assert.equal(formal.calls.length, 1);

    const draft = fixture();
    const draftResult: any = await draft.handlers.h3_patch_clip_text!({
        projectId: "project-1", nodeId: "h3-1", segmentId: "s1",
        replacements: [{ oldText: "灯笼高悬", newText: "灯笼低垂" }], operationId: "patch-draft-ok",
    });
    assert.equal(draftResult.applied, true);
    assert.equal(draftResult.source, undefined, "草稿直改不标 direct_clip_edit");
});

test("h3_cancel_clip_task 按 Clip 发现并取消子任务，scope=parent 取消父任务", async () => {
    const f = fixture();
    const child: any = await f.handlers.h3_cancel_clip_task!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1" });
    assert.equal(child.cancelled, true);
    assert.equal(child.scope, "child");
    assert.equal(child.task.id, "child-1");
    assert.equal(child.task.status, "cancelled");
    assert.equal(child.parentTaskId, "parent-1");
    const parent: any = await f.handlers.h3_cancel_clip_task!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1", scope: "parent" });
    assert.equal(parent.scope, "parent");
    assert.equal(parent.task.id, "parent-1");
});

test("h3_cancel_clip_task 无任务时返回结构化 TASK_NOT_FOUND", async () => {
    const f = fixture({ segment: { runtimeTaskId: "", parentTaskId: "", status: "idle" } });
    await assert.rejects(
        f.handlers.h3_cancel_clip_task!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1" }),
        (error: any) => {
            assert.equal(error.code, "TASK_NOT_FOUND");
            assert.equal(error.details.expected.taskId, null);
            assert.equal(error.details.expected.storageKey, "video:s1-old");
            return true;
        },
    );
});

test("MCP authoring context distinguishes scene, character and first-frame; a contradictory edit writes nothing", async () => {
    const ref = (id: string, label: string, role: string, subjectId: string, usage = "reference") => ({
        id, assetId: id, enabled: true, label, role, subjectId, usage, mediaType: "image", storageKey: "image:" + id,
    });
    const prompt = "subject_definitions:\n<Subject 1> is the scene from <Picture 1>.\n<Subject 2> is 慕璃 from <Picture 3>.\nsummary:\n<Subject 2> enters <Subject 1>.";
    const { calls, handlers, segment } = fixture({ segment: {
        prompt, productionClipProjection: { targetId: "SEG1" },
        referenceBindings: [ref("sc", "河底场景", "scene", "ENV"), ref("kf", "首帧", "keyframe", "anchor", "first_frame"), ref("mu", "慕璃", "character_identity", "MU")],
        referenceOrder: ["sc", "kf", "mu"],
    } });
    const input = { projectId: "project-1", nodeId: "h3-1", segmentId: "s1" };
    const result: any = await handlers.h3_get_clip_references(input);
    assert.deepEqual(result.subjectMap.map((r: any) => [r.id, r.name, r.ordinal, r.pictures]), [["ENV", "河底场景", 1, [1]], ["MU", "慕璃", 2, [3]]]);
    const expanded: any = await handlers.h3_get_clip({ ...input, include: ["references"] });
    assert.deepEqual(expanded.subjectMap, result.subjectMap);
    await assert.rejects(async () => handlers.h3_patch_clip_text({ ...input, allowDirectClipEdit: true, reason: "检查正式画布提示词提交前编号", replacements: [{ oldText: "<Picture 3>", newText: "<Picture 2>" }] }), (error: any) => {
        assert.equal(error.code, "prompt_subject_reference_conflict");
        assert.deepEqual(error.details.subjectMap, result.subjectMap);
        return true;
    });
    assert.equal(calls.length, 0);
    assert.equal(segment.prompt, prompt);
});

test("a stale or unrelated explicit task ID cannot override current Clip ownership; child stop never escalates", async () => {
    const f = fixture();
    await assert.rejects(f.handlers.h3_cancel_clip_task!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1", taskId: "other" }), (error: any) => error.code === "TASK_BINDING_CHANGED");
    const queued = fixture({ segment: { runtimeTaskId: "", parentTaskId: "parent-1", status: "queued" } });
    await assert.rejects(queued.handlers.h3_cancel_clip_task!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s1" }), (error: any) => error.code === "TASK_NOT_FOUND");
});
