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
    await assert.rejects(() => handlers.h3_get_clip!({ projectId: "project-1", nodeId: "h3-1", segmentId: "stale" }), /当前 Clip ID：s1、s2.*h3_get_node/);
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
    assert.match(rejected.message, /request_director_clip_refresh|production_compile/);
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
