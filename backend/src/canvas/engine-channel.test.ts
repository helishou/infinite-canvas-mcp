import assert from "node:assert/strict";
import test from "node:test";

import { findChannelConfig, findComfyuiEngineTarget, findEngineChannel, isEngineModel } from "./engine-channel.js";

/** 引擎渠道解析：模型名 → 渠道 baseUrl/token。渠道是唯一配置入口，不再有全局开关。 */

const CONFIG = {
    channels: [
        { id: "local", kind: "comfyui", models: [{ name: "2.1", workflows: ["a.json"] }] },
        { id: "eng", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300/", apiKey: "tok", models: [{ name: "2.1", capability: "image" }, { name: "H3 高速大动态", capability: "video" }] },
        { id: "nokey", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8400", models: [{ name: "裸引擎", capability: "image" }] },
        { id: "no-url", kind: "local", apiFormat: "openai", models: [{ name: "没地址", capability: "image" }] },
        { id: "gem", kind: "local", apiFormat: "gemini", baseUrl: "http://127.0.0.1:8500", models: [{ name: "gemini-pro", capability: "image" }] },
    ],
};

test("渠道 id 前缀优先：同一个模型名在多个渠道时按 channelId 定位", () => {
    assert.deepEqual(findEngineChannel(CONFIG, "eng::2.1"), {
        channelId: "eng",
        baseUrl: "http://127.0.0.1:8300",
        token: "tok",
        model: "2.1",
    });
    // 没有前缀时按模型名找，命中的是引擎渠道
    assert.equal(findEngineChannel(CONFIG, "H3 高速大动态")?.baseUrl, "http://127.0.0.1:8300");
});

test("不是引擎渠道 / 缺 baseUrl 时返回 null（回落原有执行器）", () => {
    assert.equal(findEngineChannel(CONFIG, "local::2.1"), null, "comfyui 渠道不走引擎");
    assert.equal(findEngineChannel(CONFIG, "gem::gemini-pro"), null, "gemini 不走 OpenAI 客户端");
    assert.equal(findEngineChannel(CONFIG, "没地址"), null, "引擎渠道缺 baseUrl = 未配置");
    assert.equal(findEngineChannel(CONFIG, "不存在的模型"), null);
    assert.equal(findEngineChannel(null, "2.1"), null);
});

test("token 可缺省；isEngineModel 与 findEngineChannel 判定一致", () => {
    assert.equal(findEngineChannel(CONFIG, "nokey::裸引擎")?.token, undefined);
    assert.equal(isEngineModel(CONFIG, "eng::2.1"), true);
    assert.equal(isEngineModel(CONFIG, "local::2.1"), false);
});

test("第三方生图 API 渠道的 gpt-image 不算引擎模型（回归：带参考图被误判 0 图片输入槽）", () => {
    // 中转站这类渠道只是 OpenAI 兼容的第三方生图 API：apiFormat=openai、有 baseUrl、kind=api，
    // 但 gpt-image-* 在 executor-registry 里声明为 direct-image，天生不属于 media-engine 工作流模型。
    const thirdParty = {
        channels: [
            {
                id: "gUIhQvjmKncb3eo3am204", name: "中转站", kind: "api", apiFormat: "openai",
                baseUrl: "https://api.kunrouai.com", apiKey: "sk-x",
                models: [{ name: "gpt-image-2.6-1k", capability: "image" }],
            },
        ],
    };
    // 带渠道前缀和裸模型名两种写法都不能被当成引擎
    assert.equal(findEngineChannel(thirdParty, "gUIhQvjmKncb3eo3am204::gpt-image-2.6-1k"), null);
    assert.equal(findEngineChannel(thirdParty, "gpt-image-2.6-1k"), null);
    assert.equal(isEngineModel(thirdParty, "gUIhQvjmKncb3eo3am204::gpt-image-2.6-1k"), false);
    // 真引擎渠道里的工作流模型照常识别，不能被这次收紧误伤
    assert.equal(findEngineChannel(CONFIG, "eng::2.1")?.baseUrl, "http://127.0.0.1:8300");
});

test("Muse2API 的 muse-image-2.0 不算引擎模型（回归：请求 /v1/models/muse-image-2.0 得到 404 Not Found）", () => {
    const muse = {
        channels: [{
            id: "muse2api-image", name: "muse2api-image", kind: "api", apiFormat: "openai",
            baseUrl: "http://127.0.0.1:18610", apiKey: "fixture",
            models: [{ name: "muse-image", capability: "image" }, { name: "muse-image-2.0", capability: "image" }],
        }],
    };
    for (const model of ["muse-image", "muse-image-2.0"]) {
        assert.equal(findEngineChannel(muse, `muse2api-image::${model}`), null);
        assert.equal(findEngineChannel(muse, model), null);
        assert.equal(isEngineModel(muse, model), false);
    }
    assert.equal(findEngineChannel(CONFIG, "eng::2.1")?.baseUrl, "http://127.0.0.1:8300");
});

test("findComfyuiEngineTarget 不把纯语音/文本渠道当引擎（回归：voiceStudio :3900 瞬失败）", () => {
    // 真实故障：voiceStudio（kind=local, apiFormat=openai, baseUrl=:3900，模型全是 audio/text）
    // 排在 engine-local 前面，被当成图片生成转发目标，端口已关 → 执行引擎不可用：fetch failed。
    const cfg = {
        channels: [
            { id: "voiceStudio", name: "voiceStudio", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:3900/v1", apiKey: "11",
              models: [{ name: "faster-whisper", capability: "text" }, { name: "kittentts", capability: "audio" }] },
            { id: "comfy", kind: "comfyui", models: [{ name: "全能图片模型P", workflows: ["a.json"] }] },
            { id: "engine-local", name: "engine-local", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300", apiKey: "e",
              models: [{ name: "全能图片模型P", capability: "image" }, { name: "H3", capability: "video" }] },
        ],
    };
    assert.equal(findComfyuiEngineTarget(cfg, "全能图片模型P"), null, "同名渠道必须明确选择");
    const target = findComfyuiEngineTarget(cfg, "comfy::全能图片模型P");
    assert.ok(target, "comfyui 渠道模型应解析到引擎目标");
    assert.equal(target!.baseUrl, "http://127.0.0.1:8300", "必须选图像引擎渠道，不能选纯语音渠道 :3900");
});

test("findChannelConfig 带出 apiFormat 与 extraBody（渠道级自定义参数）", () => {
    const withExtra = {
        channels: [
            { id: "eng", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300", extraBody: { params: { 加速: true } }, models: [{ name: "2.1" }] },
        ],
    };
    const channel = findChannelConfig(withExtra, "eng::2.1");
    assert.equal(channel?.apiFormat, "openai");
    assert.deepEqual(channel?.extraBody, { params: { 加速: true } });
});

test("engineModel 覆盖：条目名不变、派发用引擎侧模型名（老模型路由到 Tela 预设）", () => {
    const cfg = {
        channels: [
            {
                id: "engine-local", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300",
                models: [
                    { name: "H3 展开流", capability: "video", engineModel: "tela-h3-preset-766adb" },
                    { name: "无覆盖", capability: "video" },
                    { name: "空白覆盖", capability: "video", engineModel: "   " },
                ],
            },
        ],
    };
    assert.equal(findEngineChannel(cfg, "engine-local::H3 展开流")?.model, "tela-h3-preset-766adb");
    assert.equal(findEngineChannel(cfg, "H3 展开流")?.model, "tela-h3-preset-766adb", "无前缀按条目名定位后同样应用覆盖");
    assert.equal(findEngineChannel(cfg, "无覆盖")?.model, "无覆盖");
    assert.equal(findEngineChannel(cfg, "空白覆盖")?.model, "空白覆盖", "空白覆盖回退条目名");
    // comfyui 渠道的模型经 findComfyuiEngineTarget 走引擎时同样应用覆盖
    const comfyCfg = {
        channels: [
            { id: "comfy", kind: "comfyui", models: [{ name: "老模型", workflows: ["a.json"], engineModel: "new-model" }] },
            { id: "engine", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300", models: [{ name: "x", capability: "image" }] },
        ],
    };
    assert.equal(findComfyuiEngineTarget(comfyCfg, "老模型")?.model, "new-model");
});

test("engine target cannot silently select an ambiguous model or removed registered model", () => {
    const config = { channels: [...CONFIG.channels, { id: "legacy", kind: "local", baseUrl: "http://127.0.0.1:8300" }] };
    assert.equal(findEngineChannel(config, "2.1"), null);
    assert.equal(findComfyuiEngineTarget(config, "2.1"), null);
    assert.equal(findChannelConfig(config, "2.1"), null);
    assert.equal(findEngineChannel(config, "eng::removed"), null);
    assert.equal(findComfyuiEngineTarget(config, "local::removed"), null);
    assert.equal(findEngineChannel(config, "legacy::old")?.model, "old");
    assert.equal(findEngineChannel(config, "eng::2.1")?.channelId, "eng");
});

test("gateway environment override never forwards an unrelated configured token", t => {
    const envKeys = ["COMFYUI2API_URL", "MEDIA_ENGINE_URL", "COMFYUI2API_TOKEN", "MEDIA_ENGINE_TOKEN"] as const;
    const before = Object.fromEntries(envKeys.map(key=>[key, process.env[key]]));
    t.after(() => { for(const key of envKeys) { if(before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } });
    for (const key of envKeys) delete process.env[key];
    const config = { channels: [{ id: "comfy", kind: "comfyui", models: [{ name: "v" }] }, { id: "engine", kind: "local", baseUrl: "http://127.0.0.1:8300", apiKey: "original" }] };
    process.env.COMFYUI2API_URL = "http://127.0.0.1:8400";
    assert.equal(findComfyuiEngineTarget(config, "comfy::v")?.token, undefined);
    process.env.COMFYUI2API_URL = "http://127.0.0.1:8300/";
    assert.equal(findComfyuiEngineTarget(config, "comfy::v")?.token, "original");
    process.env.COMFYUI2API_URL = "http://127.0.0.1:8400";
    process.env.COMFYUI2API_TOKEN = "explicit";
    assert.equal(findComfyuiEngineTarget(config, "comfy::v")?.token, "explicit");
});
