import assert from "node:assert/strict";
import test from "node:test";

import { pluginMcp } from "./mcp.js";
import { compilePluginInputSchema } from "../../server/plugin-json-schema.js";

test("H3 视频计划公开 schema 在调用前指出 id 和 timeline.end", () => {
    const tool = pluginMcp.tools.find((item) => item.id === "h3_apply_video_plan")!;
    const validator = compilePluginInputSchema(tool.inputJsonSchema);
    const base = { projectId: "p", nodeId: "n", segments: [{ duration: 7, timeline: [{ start: 0, end: 7 }] }] };
    assert.throws(() => validator.validateInput(base), /segments\.0\.id/);
    assert.throws(() => validator.validateInput({ ...base, segments: [{ id: "S01", duration: 7, timeline: [{ start: 0 }] }] }), /segments\.0\.timeline\.0\.end/);
});

test("H3 视频计划公开 schema 描述参考素材必需字段", () => {
    const tool = pluginMcp.tools.find((item) => item.id === "h3_apply_video_plan")!;
    const schema: any = tool.inputJsonSchema;
    const referenceSchema = schema.properties.segments.items.properties.references.items;
    assert.deepEqual(referenceSchema.required, ["nodeId", "role", "order", "storageKey", "name", "type"]);
    assert.equal(referenceSchema.properties.role.enum.includes("character_identity"), true);
    assert.deepEqual(referenceSchema.properties.type.enum, ["image", "video", "audio"]);
    for (const key of referenceSchema.required) assert.ok(referenceSchema.properties[key], `references.${key} must be documented`);
    const validator = compilePluginInputSchema(schema);
    const input = { projectId: "p", nodeId: "n", segments: [{ id: "s", duration: 1, timeline: [{ start: 0, end: 1 }], references: [{ nodeId: "img", role: "scene", order: 0, storageKey: "image:1", name: "场景图", type: "image" }] }] };
    assert.doesNotThrow(() => validator.validateInput(input));
});

test("H3 设置参考绑定公开完整 ReferenceBinding 契约", () => {
    const tool = pluginMcp.tools.find((item) => item.id === "h3_set_reference_bindings")!;
    const schema: any = tool.inputJsonSchema;
    const bindingSchema = schema.properties.bindings.items;
    assert.deepEqual(bindingSchema.required, ["id", "assetId", "label", "role", "tags", "enabled", "usage"]);
    assert.equal(bindingSchema.properties.role.enum.includes("scene"), true);
    assert.deepEqual(bindingSchema.properties.usage.enum, ["reference", "first_frame", "last_frame"]);
    assert.equal(schema.properties.expectedBindings.items, bindingSchema);
    const validator = compilePluginInputSchema(schema);
    const input = { projectId: "p", nodeId: "n", segmentId: "s", bindings: [{ id: "b", assetId: "a", label: "场景", role: "scene", tags: [], enabled: true, usage: "reference" }] };
    assert.doesNotThrow(() => validator.validateInput(input));
    assert.throws(() => validator.validateInput({ ...input, bindings: [{ ...input.bindings[0], assetId: undefined }] }), /assetId/);
});

test("整表替换绑定时段初无绑定的 CAS 基线编码为 null 哨兵", async () => {
    const { calls, handlers } = fixture();
    await handlers.h3_set_reference_bindings!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s2", bindings: [] });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][0].expectedFields, { referenceBindings: null });
});

function fixture() {
    const project: any = {
        id: "project-1",
        revision: 7,
        nodes: [
            {
                id: "h3-1",
                type: "minimax-h3",
                metadata: {
                    segments: [
                        { id: "s1", status: "success", result: "media:s1", modelName: "b25-49", megapixels: 0.2, sampler: "er_sde", scheduler: "simple", duration: 8.5, taskMode: "ref2va", prompt: "上一段" },
                        { id: "s2", status: "idle", modelName: "wrong-draft", megapixels: 1.5, sampler: "res_multistep", scheduler: "karras", duration: 10, taskMode: "ref2va", prompt: "旧草稿" },
                    ],
                },
            },
            {
                id: "character-1",
                type: "character",
                title: "沈昭宁",
                metadata: {
                    characterName: "沈昭宁",
                    characterAssetId: "asset-character-1",
                    characterImages: [
                        { url: "https://media.test/1.png", storageKey: "image:1", outfit: "三年前" },
                        { url: "https://media.test/2.png", storageKey: "image:2", outfit: "婚后" },
                        { url: "https://media.test/3.png", storageKey: "image:3", outfit: "夜行" },
                    ],
                },
            },
        ],
        connections: [],
    };
    const calls: any[] = [];
    const backend = {
        backendUrl: "http://backend.test",
        listCanvasProjects: async () => [project],
        getCanvasProject: async (projectId: string) => projectId === project.id ? project : null,
        applyCanvasOperations: async (_projectId: string, operations: any[], _expectedRevision?: number) => {
            calls.push(operations);
            for (const operation of operations) {
                if (operation.type === "update_h3_segment") {
                    const node = project.nodes.find((item: any) => item.id === operation.nodeId);
                    const segment = node.metadata.segments.find((item: any) => item.id === operation.segmentId);
                    Object.assign(segment, operation.patch);
                } else if (operation.type === "connect_nodes") {
                    project.connections.push({ fromNodeId: operation.fromNodeId, toNodeId: operation.toNodeId, role: operation.role, order: operation.order });
                }
            }
            project.revision += 1;
            return { project, revision: project.revision, operationResults: [] };
        },
    };
    const context: any = {
        backend,
        getCanvasProject: async (projectId: string) => projectId === project.id ? project : null,
        getCanvasNode: async (id: string) => project.nodes.find((node: any) => node.id === id) || null,
        getCanvasNodes: async () => project.nodes,
    };
    const handlers = pluginMcp.createHandler(context);
    return { project, calls, backend, handlers, handler: handlers.h3_prepare_clip! };
}

test("H3 分镜 dryRun 只读预检；错误节点类型和绑定不增加 revision", async () => {
    const { project, calls, handlers } = fixture();
    const segment = project.nodes[0].metadata.segments[1];
    segment.referenceBindings = [{ id: "frame-binding", assetId: "frame-asset", label: "分镜图", role: "storyboard", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: "image:frame" }];
    const base = { projectId: project.id, nodeId: "h3-1", segmentId: "s2", openingDescription: "开场", shots: [{ description: "走入画面", pictureBindingId: "frame-binding" }], overallSoundscape: "脚步声", nonDiegeticMusic: "无" };
    const preview: any = await handlers.h3_write_storyboard_prompt!({ ...base, dryRun: true });
    assert.equal(preview.applied, false);
    assert.match(preview.prompt, /走入画面/);
    assert.equal(project.revision, 7);
    assert.equal(calls.length, 0);
    await assert.rejects(handlers.h3_write_storyboard_prompt!({ ...base, shots: [{ ...base.shots[0], pictureBindingId: "frame-asset" }] }), /收到的是 assetId/);
    assert.equal(project.revision, 7);
    project.nodes[0].type = "config";
    await assert.rejects(handlers.h3_apply_video_plan!({ projectId: project.id, nodeId: "h3-1", segments: [{ id: "clip", duration: 1, timeline: [{ start: 0, end: 1 }] }] }), /nodeType=minimax-h3:video/);
    assert.equal(calls.length, 0);
});

test("h3_prepare_clip 一次原子写入继承参数、角色组和已有节点连接", async () => {
    const { project, calls, handler } = fixture();
    const result: any = await handler({
        projectId: "project-1",
        nodeId: "h3-1",
        segmentId: "s2",
        patch: { sourceShotId: "S01-04~S01-06", title: "第二段", duration: 9, prompt: "<Subject 1>\n第二段动作" },
        characters: [{ characterNodeId: "character-1", subjectId: "shen-zhao", selectedOutfitStorageKeys: ["image:1"], voiceEnabled: false }],
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].some((operation: any) => operation.type === "add_node"), false);
    assert.equal(calls[0].filter((operation: any) => operation.type === "update_h3_segment").length, 1);
    // 段初无角色组/绑定时，跨进程 CAS 基线必须编码为 null 哨兵，JSON 传输后键不丢失（见 expectedFieldValue）。
    const prepareOp = calls[0].find((operation: any) => operation.type === "update_h3_segment");
    assert.deepEqual(prepareOp.expectedFields, { h3CharacterGroups: null, referenceBindings: null });
    assert.equal(calls[0].filter((operation: any) => operation.type === "connect_nodes").length, 1);
    const target = project.nodes[0].metadata.segments[1];
    assert.equal(target.modelName, "b25-49");
    assert.equal(target.megapixels, 0.2);
    assert.equal(target.sampler, "er_sde");
    assert.equal(target.duration, 9);
    const group = Object.values(target.h3CharacterGroups)[0] as any;
    assert.equal(group.characterNodeId, "character-1");
    assert.equal(group.outfits.length, 3);
    assert.deepEqual(group.outfits.filter((outfit: any) => outfit.enabled).map((outfit: any) => outfit.storageKey), ["image:1"]);
    assert.equal(result.committed, true);
    assert.equal(result.revision, project.revision);
    assert.equal(result.values.sourceShotId, "S01-04~S01-06");
    assert.equal(result.values.megapixels, 0.2);
    assert.ok(/^[a-f0-9]{64}$/.test(result.fieldSummaries.h3CharacterGroups.sha256));
    assert.ok(/^[a-f0-9]{64}$/.test(result.fieldSummaries.referenceBindings.sha256));
});

test("h3_prepare_clip 预检失败时不写入部分状态", async () => {
    const { project, calls, handler } = fixture();
    delete project.nodes[1].metadata.characterAssetId;
    await assert.rejects(() => handler({
        projectId: "project-1",
        nodeId: "h3-1",
        segmentId: "s2",
        patch: { prompt: "<Subject 1>" },
        characters: [{ characterNodeId: "character-1", selectedOutfitStorageKeys: ["image:1"] }],
    }), /characterAssetId/);
    assert.equal(calls.length, 0);
    assert.equal(project.nodes[0].metadata.segments[1].prompt, "旧草稿");
});

test("h3_get_clip 默认只返回总览，详细内容由定向工具读取", async () => {
    const { handlers } = fixture();
    const input = { projectId: "project-1", nodeId: "h3-1", segmentId: "s2" };
    const overview: any = await handlers.h3_get_clip!(input);
    assert.equal(overview.segment.id, "s2");
    assert.equal(overview.prompt.semanticLength, 3);
    assert.equal(overview.runtimeFieldCount > 0, true);
    assert.equal("snapshot" in overview, false);
    assert.equal("runtime" in overview, false);
    assert.equal("references" in overview, false);

    const detailed: any = await handlers.h3_get_clip!({ ...input, include: ["prompt", "references", "runtime"] });
    assert.equal(detailed.prompt.semantic, "旧草稿");
    assert.deepEqual(detailed.references, []);
    assert.equal(detailed.runtime.modelName, "wrong-draft");
    assert.equal(typeof detailed.timings.projectReadMs, "number");

    const prompt: any = await handlers.h3_get_clip_prompt!(input);
    assert.equal(prompt.prompt.semantic.characters, 3);
    assert.equal(prompt.prompt.semantic.bytes, 9);
    assert.match(prompt.prompt.semantic.sha256, /^[a-f0-9]{64}$/);
    const runtime: any = await handlers.h3_get_clip_runtime!(input);
    assert.equal(runtime.runtime.modelName, "wrong-draft");
    const references: any = await handlers.h3_get_clip_references!(input);
    assert.deepEqual(references.references, []);
});

test("H3 保存参数读取不调用预览，默认 effective 行为保持兼容", async () => {
    const { backend, handlers } = fixture();
    let previews = 0;
    (backend as any).previewH3Generation = async () => { previews++; return { clips: [{}], planHash: "preview" }; };
    const input = { projectId: "project-1", nodeId: "h3-1", segmentId: "s2" };
    await handlers.h3_get_clip_runtime!({ ...input, view: "saved" });
    await handlers.h3_get_clip!({ ...input, include: ["runtime"] });
    assert.equal(previews, 0);
    await handlers.h3_get_clip_runtime!(input);
    assert.equal(previews, 1);
});

test("h3_get_node 只返回当前 Clip 索引，不泄漏整段 metadata", async () => {
    const { project, handlers } = fixture();
    project.nodes[0].metadata.segments[0].prompt = "长提示词".repeat(100_000);
    const node: any = await handlers.h3_get_node!({ projectId: "project-1", nodeId: "h3-1" });
    assert.deepEqual(node.segments.map((segment: any) => [segment.id, segment.index]), [["s1", 0], ["s2", 1]]);
    assert.equal(node.segments[0].hasResult, true);
    assert.equal("metadata" in node, false);
    assert.ok(JSON.stringify(node).length < 1_000);
    await assert.rejects(() => handlers.h3_get_clip!({ projectId: "project-1", nodeId: "h3-1", segmentId: "stale" }), /当前 Clip ID 与制作段 ID：s1、s2.*h3_get_node/);
});

test("h3_run_all_clips 可从指定组首不跳过已完成段地提交潜空间续写", async () => {
    const { backend, handlers } = fixture();
    const requests: any[] = [];
    (backend as any).canvasRunGeneration = async (request: any) => {
        requests.push(request);
        return { task: { id: "chain-task", kind: "canvas-h3-run", status: "queued", projectId: "project-1", progress: 0, outputs: [] } };
    };
    await handlers.h3_run_all_clips!({ projectId: "project-1", nodeIds: ["h3-1"], startSegmentId: "s1", skipCompleted: false });
    assert.deepEqual(requests[0], {
        mode: "video", operation: "h3-run", projectId: "project-1", nodeIds: ["h3-1"], segmentId: "s1",
        runFromCurrent: true, skipCompleted: false, params: {},
    });
    await assert.rejects(() => handlers.h3_run_all_clips!({ projectId: "project-1", nodeIds: ["h3-1"], startSegmentId: "missing", skipCompleted: false }), /精确选择一个/);
    assert.equal(requests.length, 1);
});

test("h3_write_storyboard_prompt 拒绝写入正式制作 Clip，草稿 Clip 不受影响", async () => {
    const { project, calls, handlers } = fixture();
    const inputBase = { projectId: "project-1", nodeId: "h3-1", openingDescription: "开场", shots: [{ description: "主体入场" }], overallSoundscape: "环境声", nonDiegeticMusic: "无" };
    // 草稿 Clip（无投影）正常放行到预检
    const draftPreview: any = await handlers.h3_write_storyboard_prompt!({ ...inputBase, segmentId: "s2", dryRun: true });
    assert.equal(draftPreview.dryRun, true);
    assert.equal(calls.length, 0);
    // 正式 Clip（带 projection）在生成前被拒，且不产生任何写操作
    const formal = project.nodes[0].metadata.segments.find((item: any) => item.id === "s1");
    formal.productionClipProjection = { targetId: "clip-fmt" };
    let rejected: any;
    try { await handlers.h3_write_storyboard_prompt!({ ...inputBase, segmentId: "s1", dryRun: true }); } catch (error) { rejected = error; }
    assert.match(rejected.message, /FORMAL_CLIP_OWNED/);
    assert.match(rejected.message, /set_director_clip_prompt/);
    assert.equal(calls.length, 0);
});

test("绑定角色组时共享资产节点 id 自动解析为本集引用节点，不需要导入副本", async () => {
    // 共享资产画布上的节点 id 与本节画布引用节点的 id 不同。以前只能导入一份副本，
    // 画布上就会出现两张一模一样的参考图。现在按 sharedAssetReference 反查引用节点。
    const { project, calls, handlers } = fixture();
    const template = project.nodes[1];
    project.nodes.push({ ...structuredClone(template), id: "entity-muli", title: "慕璃",
        metadata: { ...structuredClone(template.metadata), characterName: "慕璃", characterAssetId: "asset-muli",
            sharedAssetReference: { dramaId: "drama-1", assetId: "AST-CHAR-MULI", sourceProjectId: "shared-canvas", sourceNodeId: "library-char-muli", writeThrough: true } } });
    const result: any = await handlers.h3_bind_existing_character_groups!({ projectId: project.id, nodeId: "h3-1", segmentId: "s2",
        characters: [{ characterNodeId: "library-char-muli", subjectId: "muli", selectedOutfitStorageKeys: ["image:1"] }] });
    assert.equal(result.groups[0].characterNodeId, "entity-muli");
    const bindOp = calls[0].find((operation: any) => operation.type === "update_h3_segment");
    assert.deepEqual(bindOp.expectedFields, { h3CharacterGroups: null, referenceBindings: null });
    const group = Object.values(project.nodes[0].metadata.segments[1].h3CharacterGroups)[0] as any;
    assert.equal(group.characterNodeId, "entity-muli");
    assert.ok(project.connections.some((connection: any) => connection.fromNodeId === "entity-muli" && connection.toNodeId === "h3-1"));
    assert.equal(project.nodes.some((node: any) => node.id === "library-char-muli"), false, "不允许为了复用资产而造本地副本");
});

test("找不到角色节点时报错并指向 production sync，而不是让调用方导入副本", async () => {
    const { calls, handlers } = fixture();
    await assert.rejects(handlers.h3_bind_existing_character_groups!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s2",
        characters: [{ characterNodeId: "library-char-unknown" }] }), /production sync/);
    assert.equal(calls.length, 0);
});

test("H3 片段读取按制作段 ID 自动定位节点，错误回执列出两套身份", async () => {
    const { project, handlers } = fixture();
    (project.nodes[0].metadata.segments[1] as any).productionClipProjection = { targetId: "clip-prod-2" };
    // 制作段 ID + 省略 nodeId：反查定位到实际所在节点。
    const located: any = await handlers.h3_get_clip_references!({ projectId: "project-1", segmentId: "clip-prod-2" });
    assert.equal(located.nodeId, "h3-1");
    assert.equal(located.segmentId, "clip-prod-2");
    // 画布 Clip ID + 错误 nodeId：仍按反查纠正到实际节点。
    const rescued: any = await handlers.h3_get_clip_references!({ projectId: "project-1", nodeId: "wrong-node", segmentId: "s2" });
    assert.equal(rescued.nodeId, "h3-1");
    // 两套身份都未命中：错误说明接受的身份并指向 h3_get_node。
    await assert.rejects(() => handlers.h3_get_clip_references!({ projectId: "project-1", segmentId: "missing" }),
        /找不到片段:missing.*两套身份反查全部 H3 节点均未命中.*h3_get_node/s);
    // 指定节点内未命中：回执列出该节点当前 Clip ID 与制作段 ID。
    await assert.rejects(() => handlers.h3_get_clip!(input_with_node()), /当前 Clip ID 与制作段 ID：s1、s2、clip-prod-2.*h3_get_node/s);
    // 批量读取无法定位单个片段所在节点，必须显式提供 nodeId。
    await assert.rejects(() => handlers.h3_get_clip!({ projectId: "project-1", segmentIds: ["s1", "s2"] }), /批量读取（segmentIds）必须提供 nodeId/);
    function input_with_node() { return { projectId: "project-1", nodeId: "h3-1", segmentId: "stale" }; }
});

test("h3_get_clip_references 返回全量 bindings 且可原样回喂 set（含 disabled）", async () => {
    const { project, handlers } = fixture();
    const segment = project.nodes[0].metadata.segments[1];
    segment.referenceBindings = [
        { id: "bind-a", assetId: "asset-a", label: "场景图", role: "scene", tags: ["场景"], enabled: true, usage: "reference", retentionLevel: "fully_preserved", subjectId: "subj-a", mediaType: "image", url: "https://media.test/a.png", storageKey: "image:a", mimeType: "image/png", pictureBindingId: "pic-a", picturePurpose: ["identity"] },
        { id: "bind-b", assetId: "asset-b", label: "停用图", role: "prop", tags: [], enabled: false, usage: "reference", storageKey: "image:b", url: "https://media.test/b.png", mimeType: "image/png", sourceNodeId: "node-b" },
        { id: "bind-c", assetId: "asset-c", label: "风格图", role: "style", tags: ["style"], enabled: true, usage: "reference", storageKey: "image:c", url: "https://media.test/c.png", mimeType: "image/png" },
    ];
    segment.prompt = "旧草稿";
    const got: any = await handlers.h3_get_clip_references!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s2" });
    assert.equal(got.bindingCount, 3);
    assert.equal(got.enabledCount, 2);
    assert.equal(got.bindings.length, 3);
    // 全字段保留（含 disabled 那条）
    const first = got.bindings[0];
    for (const key of ["id", "assetId", "label", "role", "tags", "enabled", "usage", "storageKey", "subjectId", "retentionLevel", "mimeType", "url", "pictureBindingId", "picturePurpose"]) assert.ok(key in first, `bindings[0] 缺 ${key}`);
    assert.equal(got.bindings[1].id, "bind-b");
    assert.equal(got.bindings[1].enabled, false);
    assert.equal(got.bindings[1].sourceNodeId, "node-b");
    // 编译后 references 语义不变；storedIndex 对账到原始 bindings 下标
    assert.equal(got.referenceCount, got.references.length);
    assert.deepEqual(got.references.map((r: any) => r.id), ["bind-a", "bind-c"]);
    for (const ref of got.references) assert.equal(got.bindings[ref.storedIndex]?.id, ref.id, `storedIndex 未对账到 ${ref.id}`);
    assert.deepEqual(got.references.map((r: any) => r.storedIndex), [0, 2]);
    // 探针：get.bindings 原样传 set，先过公开 schema 校验，再调 handler
    const setTool = pluginMcp.tools.find((item) => item.id === "h3_set_reference_bindings")!;
    const validator = compilePluginInputSchema(setTool.inputJsonSchema);
    const setInput = { projectId: "project-1", nodeId: got.nodeId, segmentId: "s2", bindings: got.bindings };
    assert.doesNotThrow(() => validator.validateInput(setInput));
    const setResult: any = await handlers.h3_set_reference_bindings!(setInput);
    assert.equal(setResult.ok, true);
    assert.equal(setResult.bindingCount, 3);
    // set 后再 get：disabled 仍在 bindings，编译序/编号不变
    const regot: any = await handlers.h3_get_clip_references!({ projectId: "project-1", nodeId: "h3-1", segmentId: "s2" });
    assert.equal(regot.bindingCount, 3);
    assert.equal(regot.bindings.some((b: any) => b.id === "bind-b" && b.enabled === false), true);
    assert.deepEqual(regot.references.map((r: any) => [r.id, r.ordinal, r.token]), got.references.map((r: any) => [r.id, r.ordinal, r.token]));
});

test("h3_run_all_clips waitForCompletion 轮询到 succeeded 并组装逐段 outputs", async () => {
    const { backend, handlers } = fixture();
    let submissions = 0;
    (backend as any).canvasRunGeneration = async () => {
        submissions++;
        return { task: { id: "parent-wait-1", kind: "canvas-h3-run", status: "queued", projectId: "project-1", progress: 0, outputs: [] } };
    };
    const sequence: any[] = [
        { id: "parent-wait-1", kind: "canvas-h3-run", status: "running", projectId: "project-1", progress: 0.5, result: { phase: "remaining", media: [] }, outputs: [] },
        {
            id: "parent-wait-1", kind: "canvas-h3-run", status: "succeeded", projectId: "project-1", progress: 1,
            result: { phase: "complete", media: [{ url: "/media/video:s1", storageKey: "video:s1", mimeType: "video/mp4" }] }, outputs: [],
        },
    ];
    let polls = 0;
    (backend as any).getTask = async () => {
        const task = sequence[Math.min(polls++, sequence.length - 1)];
        const events = task.status === "succeeded"
            ? [{ id: 1, taskId: "parent-wait-1", type: "clip_completed", payload: { nodeId: "h3-1", segmentId: "s1", childTaskId: "child-s1", output: { url: "/media/video:s1", storageKey: "video:s1", mimeType: "video/mp4" } }, createdAt: "2026-12-13T00:00:00.000Z" }]
            : [];
        return { task, events };
    };
    const result: any = await handlers.h3_run_all_clips!({ projectId: "project-1", nodeIds: ["h3-1"], waitForCompletion: true, timeoutMs: 5000, pollMs: 250 }, {} as any, undefined as any);
    assert.equal(submissions, 1);
    assert.equal(result.wait.status, "succeeded");
    assert.equal(result.wait.detailLevel, "segment");
    assert.deepEqual(result.wait.outputs, [{ segmentId: "s1", nodeId: "h3-1", storageKey: "video:s1", taskId: "child-s1", url: "/media/video:s1", mimeType: "video/mp4" }]);
    assert.deepEqual(result.wait.pending, []);
    assert.deepEqual(result.wait.blocked, []);
});

test("h3_run_all_clips wait 超时回 timeout+pending 且只提交 1 次（不重提）", async () => {
    const { backend, handlers } = fixture();
    let submissions = 0;
    (backend as any).canvasRunGeneration = async () => {
        submissions++;
        return { task: { id: "parent-wait-2", kind: "canvas-h3-run", status: "queued", projectId: "project-1", progress: 0, outputs: [] } };
    };
    (backend as any).getTask = async () => ({
        task: { id: "parent-wait-2", kind: "canvas-h3-run", status: "running", projectId: "project-1", progress: 0.1, result: { media: [] }, outputs: [] },
        events: [],
    });
    const result: any = await handlers.h3_run_all_clips!({ projectId: "project-1", nodeIds: ["h3-1"], waitForCompletion: true, timeoutMs: 1000, pollMs: 250 }, {} as any, undefined as any);
    assert.equal(result.wait.status, "timeout");
    assert.deepEqual(result.wait.pending, ["parent-wait-2"]);
    assert.equal(result.wait.progress, 0.1);
    assert.equal(submissions, 1, "超时不重提：canvasRunGeneration 只调用 1 次");
});

test("h3_run_all_clips wait 父 failed 有 outputs 时回 partial 并带 blocked", async () => {
    const { backend, handlers } = fixture();
    (backend as any).canvasRunGeneration = async () => ({
        task: { id: "parent-wait-3", kind: "canvas-h3-run", status: "queued", projectId: "project-1", progress: 0, outputs: [] },
    });
    (backend as any).getTask = async () => ({
        task: {
            id: "parent-wait-3", kind: "canvas-h3-run", status: "failed", projectId: "project-1", progress: 1,
            error: "Clip 2 生成失败；其余 1 个 Clip 已继续完成。",
            result: { phase: "complete_with_clip_failures", media: [{ url: "/media/video:s1", storageKey: "video:s1", mimeType: "video/mp4" }], clipFailures: [{ nodeId: "h3-1", segmentId: "s2", message: "生成失败" }] },
            outputs: [],
        },
        events: [],
    });
    const result: any = await handlers.h3_run_all_clips!({ projectId: "project-1", nodeIds: ["h3-1"], waitForCompletion: true, timeoutMs: 5000, pollMs: 250 }, {} as any, undefined as any);
    assert.equal(result.wait.status, "partial");
    assert.equal(result.wait.detailLevel, "parent");
    assert.deepEqual(result.wait.outputs, [{ url: "/media/video:s1", storageKey: "video:s1", mimeType: "video/mp4" }]);
    assert.deepEqual(result.wait.blocked, [{ segmentId: "s2", nodeId: "h3-1", taskId: "parent-wait-3", error: "生成失败" }]);
});

test("h3_run_all_clips waitForCompletion 缺省保持旧行为（立即返回摘要、无 wait）", async () => {
    const { backend, handlers } = fixture();
    let submissions = 0;
    let polls = 0;
    (backend as any).canvasRunGeneration = async () => {
        submissions++;
        return { task: { id: "parent-default", kind: "canvas-h3-run", status: "queued", projectId: "project-1", progress: 0, outputs: [] } };
    };
    (backend as any).getTask = async () => { polls++; throw new Error("默认路径不应轮询 getTask"); };
    const result: any = await handlers.h3_run_all_clips!({ projectId: "project-1", nodeIds: ["h3-1"] }, {} as any, undefined as any);
    assert.equal(submissions, 1);
    assert.equal(polls, 0);
    assert.equal(result.id, "parent-default");
    assert.equal(result.status, "queued");
    assert.equal("wait" in result, false);
});

test("H3 reference inspection accepts a new unselected outfit and identifies a removed selected outfit without writing", async () => {
    const { project, calls, handlers } = fixture();
    const input = { projectId: "project-1", nodeId: "h3-1", segmentId: "s2" };
    await handlers.h3_bind_existing_character_groups!({ ...input, characters: [{ characterNodeId: "character-1", selectedOutfitStorageKeys: ["image:2"] }] });
    const actor = project.nodes[1];
    const selectedImage = actor.metadata.characterImages[1];
    actor.metadata.characterImages.unshift({ ...selectedImage, storageKey: "image:4", url: "https://media.test/4.png" });
    const view: any = await handlers.h3_get_clip_references!(input);
    assert.equal(view.references[0].storageKey, "image:2");
    assert.equal(view.issues.some((issue: any) => issue.severity === "error"), false);
    actor.metadata.characterImages = actor.metadata.characterImages.filter((image: any) => image.storageKey !== "image:2");
    await assert.rejects(handlers.h3_set_reference_bindings!({ ...input, bindings: [] }), /image:2.*h3CharacterGroups/);
    assert.equal(calls.length, 1, "invalid edit must be rejected before sending an ops command");
});
