import assert from "node:assert/strict";
import test from "node:test";
import { pluginMcp } from "./mcp.js";
import { h3PluginManifest } from "../../../../plugins/canvas/minimax-h3/src/manifest.js";
import { buildH3SetVideoModelUpdates } from "./model-switch.js";

const AI_CONFIG = {
    channels: [{
        id: "engine-local", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300",
        models: [
            { name: "MAGI-2", capability: "video", engineModel: "magi2", videoRatios: ["16:9"], videoResolutions: ["480p"] },
            { name: "H3展开流tela", capability: "video" },
        ],
    }],
};

function fixture() {
    const project: any = {
        id: "model-project", revision: 4, connections: [], nodes: [{
            id: "h3-model", type: "minimax-h3:video", title: "model",
            metadata: {
                segments: [
                    { id: "s1", title: "one", duration: 10, taskMode: "ref2va", prompt: "An empty room.", status: "idle", referenceBindings: [], aspectRatio: "16:9", megapixels: 0.4,
                        selectedVideoModel: "engine-local::H3展开流tela", selectedVideoModelEnabled: true,
                        selectedVideoModelFieldValues: { "engine-local::H3展开流tela": { __canvasH3ResolutionTier: "1080p" }, "engine-local::H3展开流tela::H3展开流tela": { width: 1920, height: 1088, __canvasH3ExplicitSize: true }, keep_me: { x: 1 } },
                        h3ParameterOverrides: ["aspectRatio"] },
                    { id: "s2", title: "two", duration: 9, taskMode: "ref2va", prompt: "Another room.", status: "idle", referenceBindings: [] },
                ],
            },
        }],
    };
    const calls: any[] = [];
    const commands = new Map<string, any>();
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    const context: any = {
        getCanvasProject: async () => structuredClone(project),
        backend: {
            get: async (path: string) => {
                requests.push({ method: "GET", path });
                if (path === "/settings/ai-config") return { ok: true, config: AI_CONFIG };
                if (path.includes("/prerun")) return { ok: true, failed: 0, warnings: 0, total: 2, items: [] };
                throw new Error(`unexpected GET ${path}`);
            },
            post: async (path: string, body: any) => {
                requests.push({ method: "POST", path, body });
                if (path.includes("/prerun")) return { ok: true, failed: 0, warnings: 1, total: 2, planHash: "plan-hash", items: [] };
                if (path === "/settings/engine-models") return { ok: true, channelId: body.channelId || "engine-local", modelId: `engine-local::${body.name}`, created: true, model: body };
                throw new Error(`unexpected POST ${path}`);
            },
            checkMcpCommandReceipt: async (operationId: string) => ({ ok: true, command: commands.get(operationId) ? structuredClone(commands.get(operationId)) : null }),
            prepareMcpCommand: async (input: any) => {
                const command = { operationId: input.operationId, tool: input.tool, status: "prepared", payload: structuredClone(input.payload), receipt: structuredClone(input.receipt), request: structuredClone(input.request) };
                commands.set(input.operationId, command);
                return structuredClone(command);
            },
            getMcpCommandReceipt: async (operationId: string) => ({ ok: true, command: commands.get(operationId) ? structuredClone(commands.get(operationId)) : null }),
            applyCanvasOperations: async (_id: string, operations: any[], revision: number, operationId?: string) => {
                calls.push({ operations: structuredClone(operations), revision, operationId });
                const next = structuredClone(project);
                for (const operation of operations) {
                    const node = next.nodes.find((item: any) => item.id === (operation.nodeId || operation.id));
                    if (operation.type === "update_h3_segment") Object.assign(node.metadata.segments.find((item: any) => item.id === operation.segmentId), operation.patch);
                    else if (operation.type === "update_node") Object.assign(node.metadata, operation.metadata);
                }
                next.revision += 1;
                Object.assign(project, next);
                const command = commands.get(operationId!);
                command.status = "committed";
                command.committedRevision = project.revision;
                command.receipt = { ...command.receipt, ok: true, committed: true, operationId, revision: project.revision, replayed: false };
                return { project: structuredClone(project), revision: project.revision, operationResults: [] };
            },
        },
    };
    return { project, calls, requests, handlers: pluginMcp.createHandler(context) as Record<string, (input: any, context: any, request: any) => Promise<any>> };
}

test("new tools are declared identically in server and web manifest", () => {
    for (const id of ["h3_set_video_model", "h3_episode_prerun", "canvas_register_engine_model"]) {
        const server = pluginMcp.tools.find(tool => tool.id === id);
        const client = h3PluginManifest.mcp.tools.find((tool: any) => tool.id === id);
        assert.ok(server, `missing server declaration ${id}`);
        assert.ok(client, `missing manifest declaration ${id}`);
        assert.deepEqual(server!.inputJsonSchema, client.inputJsonSchema);
        assert.equal(server!.description, client.description);
    }
});

test("MAGI-2 model switch derives the engine workflow key and keeps other model presets", () => {
    const segments = [
        { id: "s1", aspectRatio: "16:9", h3ParameterOverrides: ["aspectRatio"], selectedVideoModelFieldValues: { "engine-local::H3展开流tela": { __canvasH3ResolutionTier: "1080p" }, keep_me: { x: 1 } } },
    ];
    const built = buildH3SetVideoModelUpdates(segments, AI_CONFIG, { model: "engine-local::MAGI-2", resolutionTier: "480p", aspectRatio: "16:9" });
    assert.equal(built.engineModel, "magi2");
    assert.equal(built.workflowKey, "engine-local::MAGI-2::magi2");
    const patch = built.updates[0].patch;
    assert.equal(patch.selectedVideoModel, "engine-local::MAGI-2");
    assert.equal(patch.selectedVideoModelEnabled, true);
    assert.equal(patch.aspectRatio, "16:9");
    assert.ok(typeof patch.megapixels === "number" && (patch.megapixels as number) > 0);
    const fields = patch.selectedVideoModelFieldValues as Record<string, any>;
    assert.equal(fields["engine-local::MAGI-2"].__canvasH3ResolutionTier, "480p");
    assert.equal(fields["engine-local::MAGI-2::magi2"].width, 864);
    assert.equal(fields["engine-local::MAGI-2::magi2"].height, 480);
    assert.equal(fields["engine-local::MAGI-2::magi2"].__canvasH3ExplicitSize, true);
    assert.deepEqual(fields["engine-local::H3展开流tela"], { __canvasH3ResolutionTier: "1080p" }, "other model preset preserved");
    assert.deepEqual(fields.keep_me, { x: 1 });
    assert.ok((patch.h3ParameterOverrides as string[]).includes("selectedVideoModel"));
    assert.ok((patch.h3ParameterOverrides as string[]).includes("aspectRatio"));
});

test("model switch validates registration, tier and explicit pixel sizes", () => {
    assert.throws(() => buildH3SetVideoModelUpdates([{ id: "s1" }], AI_CONFIG, { model: "engine-local::未登记" }), /未在画布设置/);
    assert.throws(() => buildH3SetVideoModelUpdates([{ id: "s1" }], AI_CONFIG, { model: "engine-local::MAGI-2", resolutionTier: "2k" }), /resolutionTier/);
    assert.throws(() => buildH3SetVideoModelUpdates([{ id: "s1" }], AI_CONFIG, { model: "engine-local::MAGI-2", width: 864 }), /width 和 height/);
    assert.throws(() => buildH3SetVideoModelUpdates([{ id: "s1" }], AI_CONFIG, { model: "engine-local::MAGI-2", segmentIds: ["missing"] }), /找不到片段/);
});

test("h3_set_video_model commits through the atomic batch update path and replays", async () => {
    const f = fixture();
    const args = { projectId: "model-project", nodeId: "h3-model", model: "engine-local::MAGI-2", resolutionTier: "480p", operationId: "switch-1", expectedRevision: 4 };
    const dry = await f.handlers.h3_set_video_model({ ...args, dryRun: true }, {}, undefined);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.count, 2);
    assert.equal(f.calls.length, 0);
    const committed = await f.handlers.h3_set_video_model(args, {}, undefined);
    assert.equal(committed.applied, true);
    assert.equal(committed.count, 2);
    assert.equal(f.calls.length, 1);
    assert.equal(f.project.revision, 5);
    assert.equal(f.project.nodes[0].metadata.segments[0].selectedVideoModel, "engine-local::MAGI-2");
    assert.equal(f.project.nodes[0].metadata.segments[1].selectedVideoModel, "engine-local::MAGI-2");
    assert.equal(f.requests.filter(item => item.path === "/settings/ai-config").length >= 1, true);
    const replay = await f.handlers.h3_set_video_model(args, {}, undefined);
    assert.equal(replay.replayed, true);
    assert.equal(f.calls.length, 1);
});

test("h3_episode_prerun routes read-only GET and execution POST to the episode route", async () => {
    const f = fixture();
    const read = await f.handlers.h3_episode_prerun({ episodeId: "ep 1", includeAll: true }, {}, undefined);
    assert.equal(read.ok, true);
    assert.equal(f.requests.at(-1)!.method, "GET");
    assert.equal(f.requests.at(-1)!.path, "/drama/episodes/ep%201/prerun?includeAll=1");
    const post = await f.handlers.h3_episode_prerun({
        episodeId: "ep-1",
        targets: [{ nodeId: "h3-model", segmentId: "s1" }],
        execution: { skipCompleted: false, forceRegenerate: true, executionOnly: true, params: { resolution: "480p", aspectRatio: "16:9" } },
    }, {}, undefined);
    assert.equal(post.planHash, "plan-hash");
    assert.equal(f.requests.at(-1)!.method, "POST");
    assert.deepEqual(f.requests.at(-1)!.body, {
        targets: [{ nodeId: "h3-model", segmentId: "s1" }],
        execution: { skipCompleted: false, forceRegenerate: true, executionOnly: true, params: { resolution: "480p", aspectRatio: "16:9" } },
    });
    await assert.rejects(() => f.handlers.h3_episode_prerun({ episodeId: "ep-1", execution: { executionOnly: true } }, {}, undefined), /targets/);
});

test("canvas_register_engine_model forwards only explicit model fields to the backend route", async () => {
    const f = fixture();
    const result = await f.handlers.canvas_register_engine_model({
        name: "MAGI-2", engineModel: "magi2", capability: "video", videoResolutions: ["480p"], videoRatios: ["16:9"],
    }, {}, undefined);
    assert.equal(result.ok, true);
    assert.equal(f.requests.at(-1)!.path, "/settings/engine-models");
    assert.deepEqual(f.requests.at(-1)!.body, { name: "MAGI-2", engineModel: "magi2", capability: "video", videoResolutions: ["480p"], videoRatios: ["16:9"] });
    await assert.rejects(() => f.handlers.canvas_register_engine_model({ name: "  " }, {}, undefined), /name/);
});
