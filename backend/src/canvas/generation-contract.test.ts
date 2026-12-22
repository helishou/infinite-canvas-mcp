import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { KNOWN_FIRST_PARTY } from "@basketikun/canvas-agent/plugin-mcp";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

function source(relativePath: string) {
    return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function canvasGenerationSources() {
    return [
        "project.tsx",
        "hooks/use-canvas-generation.ts",
        "hooks/use-canvas-generation-requests.ts",
        "hooks/use-canvas-generation-retry.ts",
        "hooks/use-canvas-generation-loop.ts",
    ].map(file => source("web/src/pages/canvas/" + file)).join("\n");
}

test("前端、Agent 和 Backend 的生成调用方共用唯一 HTTP 入口", () => {
    const api = source("canvas-agent/src/canvas/generation-api.ts");
    assert.match(api, /CANVAS_GENERATION_PATH = "\/canvas\/generation"/);
    assert.match(api, /CANVAS_TASKS_PATH = "\/tasks"/);
    const callers = [
        "web/src/services/backend-api.ts",
        "canvas-agent/src/runtime/backend-client.ts",
        "backend/src/server/canvas-generation-routes.ts",
    ];
    for (const file of callers) {
        const text = source(file);
        assert.match(text, /CANVAS_GENERATION_PATH/);
        assert.doesNotMatch(text, /\/canvas\/(?:h3\/runs|image-generation)/);
    }
    assert.match(source("backend/src/mcp.ts"), /backendApi\.canvasRunGeneration/);
    assert.match(source("canvas-agent/src/plugins/minimax-h3/mcp.ts"), /context\.backend\.canvasRunGeneration/);
});

test("Backend 消费的 H3 更新契约要求稳定 segmentId，不暴露数组下标", async () => {
    const plugin = await KNOWN_FIRST_PARTY["minimax-h3"].load();
    const tool = plugin.tools.find((item) => item.id === "h3_update_clips");
    assert.ok(tool);
    const schema = tool.inputJsonSchema as Record<string, any>;
    assert.deepEqual(schema.required, ["projectId", "nodeId"]);
    assert.deepEqual(schema.properties.updates.items.required, ["segmentId"]);
    assert.equal(schema.properties.updates.items.properties.segmentId.type, "string");
    assert.equal(schema.properties.updates.items.additionalProperties, false);
    assert.equal(Object.hasOwn(schema.properties.updates.items.properties, "segmentIndex"), false);
});

test("取消与重试由所有客户端共用 Backend 任务端点", () => {
    const web = source("web/src/services/backend-api.ts");
    const agent = source("canvas-agent/src/runtime/backend-client.ts");
    const pluginHost = source("web/src/pages/canvas/hooks/use-plugin-host.tsx");
    const control = source("web/src/services/api/canvas-h3-task-control.ts");
    for (const caller of [web, agent]) {
        assert.match(caller, /canvasTaskActionPath\(id,\s*"cancel"\)/);
        assert.match(caller, /canvasTaskActionPath\(id,\s*"retry"\)/);
    }
    assert.match(pluginHost, /import\s*\{\s*canvasH3TaskControl\s*\}\s*from\s*["']@\/services\/api\/canvas-h3-task-control["']/);
    assert.match(pluginHost, /\.\.\.canvasH3TaskControl\(projectId\)/);
    assert.match(control, /import\s*\{\s*canvasTaskActionPath\s*\}\s*from\s*["']@basketikun\/canvas-agent\/generation-api["']/);
    assert.match(control, /cancelCanvasH3Task:\s*async\s*\(id, binding\)\s*=>\s*\{\s*const data = await request<[\s\S]*?>\(\s*"POST",\s*canvasTaskActionPath\(id,\s*"cancel"\)/);
    for (const caller of [web, agent, pluginHost, control]) {
        // Forbid both a relative literal and a path appended to an interpolated base URL.
        // /comfy/tasks is an independent, upstream API.
        assert.doesNotMatch(caller, /["'`}]\/tasks\//);
    }
});

test("浏览器自定义脚本也先创建 Backend 权威任务", () => {
    const service = source("backend/src/canvas/generation-service.ts");
    const page = canvasGenerationSources();
    const worker = source("web/src/services/api/canvas-browser-task.ts");
    assert.match(service, /resolveModelScript[\s\S]*browserScript\.start/);
    assert.match(service, /requiresBrowserProvider[\s\S]*browser-provider/);
    assert.match(page, /maskEditImageNode[\s\S]*runCanvasImageTask/);
    assert.match(page, /generateAngleNode[\s\S]*runCanvasImageTask/);
    assert.match(page, /writeBackToSelf[\s\S]*writeBackToTarget: true/);
    assert.doesNotMatch(page, /requestEdit|requestGeneration|requestImageQuestion|requestVideoGeneration|requestAudioGeneration/);
    assert.match(worker, /claimBackendBrowserTask[\s\S]*completeBackendBrowserTask/);
    assert.match(worker, /uploadMediaFile[\s\S]*mediaHandle/);
    assert.doesNotMatch(source("backend/src/canvas/browser-script-dispatcher.ts"), /new Function|node:vm/);
});

test("媒体结果占位节点只由 Backend 创建，网页不再复制一套布局逻辑", () => {
    const target = source("backend/src/canvas/generation-target.ts");
    const page = canvasGenerationSources();
    for (const dispatcher of ["image-dispatcher.ts", "video-dispatcher.ts", "audio-dispatcher.ts", "browser-script-dispatcher.ts"]) {
        assert.match(source(`backend/src/canvas/${dispatcher}`), /prepareCanvasGenerationTarget/);
    }
    assert.match(target, /Media result-node creation belongs to Backend/);
    assert.doesNotMatch(page, /const (?:rootNode|videoNode|audioNode): CanvasNodeData/);
    assert.match(page, /网页不再自行创建占位节点/);
});
