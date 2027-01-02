import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import "@/i18n";
import { StudioSettingsTab, loadStudioSettings, type StudioProductionSettings } from "./studio-settings-tab";
import { saveStudioVoiceProfiles } from "./studio-settings-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

function render(override: Partial<StudioProductionSettings> = {}) {
    useCanvasStore.setState({ folders: [] } as never);
    const settings: StudioProductionSettings = { ...loadStudioSettings("drama"), ...override };
    return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(StudioSettingsTab, {
        dramaId: "drama",
        settings,
        onChange: () => undefined,
        onSave: () => undefined,
        onReset: () => undefined,
        saving: false,
        onRedoRefs: () => undefined,
    })));
}

test("参考图默认方案：自动和具体方案都可选，默认选中自动且允许应用", () => {
    const html = render();
    const group = html.match(/<div[^>]*data-studio-reference-layout[^>]*>/)?.[0] || "";
    assert.ok(group, "必须渲染设定版式选择区（影策资产方案卡片）");
    assert.doesNotMatch(group, /\sdisabled(?:=|\s|>)/, "设定版式不再是只读 disabled");
    assert.match(html, /自定义 \/ 自动/);
    assert.match(html, /data-studio-reference-layout-option="portrait"/, "角色定妆照是真实方案 id");
    assert.match(html, /data-studio-reference-layout-option="turnaround"/, "三视图设定板是真实方案 id");
    assert.match(html, /data-studio-reference-layout-apply/);
    assert.match(html, /应用到本剧全部设定/);
    const auto = html.match(/<button[^>]*data-studio-reference-layout-option="auto"[^>]*>/)?.[0] || "";
    assert.match(auto, /aria-checked="true"/);
    assert.doesNotMatch(auto, /\sdisabled(?:=|\s|>)/);
    const apply = html.match(/<button[^>]*data-studio-reference-layout-apply[^>]*>/)?.[0] || "";
    assert.ok(apply && !/\sdisabled(?:=|\s|>)/.test(apply), "自动方案下也应允许批量应用");
    // 真实 /ops 载荷与角色、场景、道具的 view_layout 映射由 studio-refresh.mjs --settings 点击验证。
});

test("重做参考图：高级操作默认折叠，入口可发现且不误触生成", () => {
    const html = render();
    const toggle = html.match(/<button[^>]*data-studio-redo-toggle[^>]*>[^<]*<\/button>/)?.[0] || "";
    assert.match(toggle, /aria-expanded="false"/);
    assert.match(toggle, /展开/);
    assert.doesNotMatch(html, /data-studio-regen-one-click|data-studio-redo-refs/);
    // 展开后入口与手动定位不调用生成的断言在 studio-refresh.mjs --settings。
});

test("transitionMs / episodeSeconds 明确标注软约束，影响拆镜提示词", () => {
    const html = render();
    const episodeHint = html.match(/<p[^>]*data-studio-soft-hint="episode-seconds"[^>]*>[\s\S]*?<\/p>/)?.[0] || "";
    const transitionHint = html.match(/<p[^>]*data-studio-soft-hint="transition-ms"[^>]*>[\s\S]*?<\/p>/)?.[0] || "";
    assert.match(episodeHint, /软约束[^<]*拆镜[^<]*时长[^<]*不[^<]*成片剪辑/);
    assert.match(transitionHint, /软约束[^<]*拆镜[^<]*转场[^<]*不[^<]*成片剪辑/);
    assert.doesNotMatch(render({ transitionMode: "hard" }), /data-studio-soft-hint="transition-ms"|data-studio-transition-ms/);
    // 字段归属验证实际下发的 storyboardRules，不要求界面展示内部 JSON 路径。
    const source = readFileSync(new URL("./index.tsx", import.meta.url), "utf8");
    const rules = source.match(/storyboardRules:\s*\{[\s\S]*?\n\s*\},/g) || [];
    assert.ok(rules.length >= 2, "流水线启动与手动改编都应带上拆镜规则");
    for (const rule of rules) {
        assert.match(rule, /episodeSeconds:\s*studioSettings\.episodeSeconds/);
        assert.match(rule, /transitionMs:\s*studioSettings\.transitionMs/);
    }
    assert.match(html, /data-studio-episode-seconds/);
    assert.match(html, /data-studio-transition-ms/);
});

test("审阅策略 reviewPolicy：有 UI 且与 reviewMode 两套闸门的关系说明清楚", () => {
    const html = render();
    assert.match(html, /data-studio-review-policy/);
    const radios = html.match(/<input[^>]*name="studio-review-policy-mode"[^>]*>/g) || [];
    assert.equal(radios.length, 4, "none / automatic / mixed / manual 四档");
    assert.match(html, /data-studio-review-policy-relation/);
    assert.match(html, /reviewMode/);
    assert.match(html, /reviewPolicy/);
    assert.match(html, /settings\.reviewPolicy/, "说明写入制作稿真值字段");
});

test("审阅策略 mixed 档展开共享资产/场次两个审核点", () => {
    const html = render({ reviewPolicy: { mode: "mixed", shared: "manual", scene: "automatic" } });
    assert.match(html, /data-studio-review-policy-points/);
    assert.match(html, /共享资产/);
    assert.match(html, /场次/);
});

test("制作阶段只读块已删除：设置页不再展示 productionStage 游标", () => {
    const html = render();
    assert.doesNotMatch(html, /data-studio-production-stage/);
    assert.doesNotMatch(html, /制作阶段（只读）/);
    const source = readFileSync(new URL("./studio-settings-tab.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(source, /data-studio-production-stage/, "读制作稿的只读游标渲染与 state 一并删除，不留死代码");
    assert.doesNotMatch(source, /PRODUCTION_STAGE_KEYS/, "不再依赖制作阶段常量");
});

test("loadStudioSettings 缺省与非法 reviewPolicy 都收敛为合法档", () => {
    const store = new Map<string, string>();
    const previous = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
    };
    try {
        const fallback = loadStudioSettings("no-such-drama");
        assert.deepEqual(fallback.reviewPolicy, { mode: "none", shared: "none", scene: "none" });
        localStorage.setItem("drama-studio:settings:bad", JSON.stringify({ reviewPolicy: { mode: "manual", shared: "automatic", scene: "none" } }));
        const bad = loadStudioSettings("bad");
        assert.deepEqual(bad.reviewPolicy, { mode: "manual", shared: "manual", scene: "manual" });
    } finally {
        (globalThis as Record<string, unknown>).localStorage = previous;
    }
});

test("音色库档案选中后真写 character.voice：cast 面板写回链路存在", () => {
    const source = readFileSync(new URL("./studio-cast-panel.tsx", import.meta.url), "utf8");
    assert.match(source, /voiceprofile:/, "音色库档案进入声音下拉");
    assert.match(source, /patch: \{ voice: voiceRecord, voice_description: voiceDescription \}/, "选中档案写 character.voice 与 voice_description");
    assert.match(source, /voice_description: voiceDescription/, "档案描述写入角色声线");
    assert.match(source, /data-studio-cast-voice-select/);
    const settings = readFileSync(new URL("./studio-settings-tab.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(settings, /marker="voice-library"/);
});

test("音色预设沿用现有设置记录，只更新当前剧目的 voiceProfiles", () => {
    const key = "drama-studio:settings:voice-test";
    const original = { assetFolderId: "assets", unknownFutureField: { keep: true }, voiceProfiles: [] };
    const store = new Map([[key, JSON.stringify(original)], ["drama-studio:settings:other", "untouched"]]);
    const previous = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).localStorage = {
        getItem: (name: string) => store.get(name) ?? null,
        setItem: (name: string, value: string) => { store.set(name, value); },
    };
    try {
        const preset = { id: "voice-original", name: "原音色", sampleRef: "audio:sample", description: "" };
        saveStudioVoiceProfiles("voice-test", (profiles) => [...profiles, preset]);
        assert.deepEqual(JSON.parse(store.get(key)!), { ...original, voiceProfiles: [preset] });
        saveStudioVoiceProfiles("voice-test", (profiles) => profiles.map((p) => ({ ...p, name: "改名" })));
        assert.equal(loadStudioSettings("voice-test").voiceProfiles?.[0]?.id, "voice-original");
        assert.equal(store.get("drama-studio:settings:other"), "untouched");
        store.set(key, "{malformed");
        assert.throws(() => saveStudioVoiceProfiles("voice-test", () => []));
        assert.equal(store.get(key), "{malformed");
    } finally {
        (globalThis as Record<string, unknown>).localStorage = previous;
    }
});
