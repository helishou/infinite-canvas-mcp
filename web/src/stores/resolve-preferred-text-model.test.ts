import { test } from "node:test";
import assert from "node:assert/strict";
import type { AiConfig } from "../stores/use-config-store";

// Config and i18n use browser storage during module initialization.
const values = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    },
});

const { defaultConfig, resolvePreferredTextModel } = await import("../stores/use-config-store");

const HERMES_MODEL = "hermes-local::custom:cc-proxy:meta/muse-ember-1.1:free";
const LOOP_MODEL = "loop-local::local";
const IMAGE_MODEL = "hermes-local::vision-only";

function makeConfig(textModel: string): AiConfig {
    return {
        ...defaultConfig,
        textModel,
        channels: [
            {
                id: "hermes-local",
                name: "Hermes",
                baseUrl: "https://api.openai.com",
                apiKey: "",
                apiFormat: "openai",
                models: [
                    { name: "custom:cc-proxy:meta/muse-ember-1.1:free", capability: "text" },
                    { name: "vision-only", capability: "image" },
                ],
            },
            {
                id: "loop-local",
                name: "本地循环",
                baseUrl: "http://127.0.0.1:8080/v1",
                apiKey: "",
                apiFormat: "openai",
                models: [{ name: "local", capability: "text" }],
            },
        ],
    };
}

test("本集未选 videoPromptModel 时优先导演引擎 Hermes 模型，不回落全局 loop-local", () => {
    const config = makeConfig(LOOP_MODEL);
    const picked = resolvePreferredTextModel(config, ["", HERMES_MODEL, config.textModel]);
    assert.equal(picked.model, HERMES_MODEL);
    assert.deepEqual(picked.rejected, []);
});

test("本集显式所选模型已登记 text 能力时优先于导演引擎模型", () => {
    const config = makeConfig(LOOP_MODEL);
    const picked = resolvePreferredTextModel(config, [LOOP_MODEL, HERMES_MODEL, config.textModel]);
    assert.equal(picked.model, LOOP_MODEL);
    assert.deepEqual(picked.rejected, []);
});

test("Hermes 模型被选但登记为 image 能力时被拒绝并点名，不静默当可用模型返回", () => {
    const config = makeConfig(LOOP_MODEL);
    const picked = resolvePreferredTextModel(config, [IMAGE_MODEL, config.textModel]);
    assert.equal(picked.model, LOOP_MODEL);
    assert.deepEqual(picked.rejected, [IMAGE_MODEL]);
});

test("导演引擎模型未登记 text 能力时回落全局但保留 rejected 供调用方提示", () => {
    const config = makeConfig(LOOP_MODEL);
    const picked = resolvePreferredTextModel(config, ["", IMAGE_MODEL, config.textModel]);
    assert.equal(picked.model, LOOP_MODEL);
    assert.deepEqual(picked.rejected, [IMAGE_MODEL]);
});

test("未登记（渠道/模型查不到）的候选按保持原样口径视为可用，不被误拒", () => {
    const config = makeConfig(LOOP_MODEL);
    const picked = resolvePreferredTextModel(config, ["removed::ghost", config.textModel]);
    assert.equal(picked.model, "removed::ghost");
    assert.deepEqual(picked.rejected, []);
});
