import assert from "node:assert/strict";
import test from "node:test";
import { storyboardRuleSummary } from "./studio-detail-panel.js";

// 分镜规则展示单一权威源 = 制作设置（localStorage drama-studio:settings:<剧目ID>，
// 经 loadStudioSettings 收敛）。此前 scriptData 读制作稿 source.settings/storyboard_rules
// （全仓无写入点，恒为空）并回退写死「标准节奏（平均 3.5 秒/镜）…」，与真实档位脱节。
test("storyboardRuleSummary 按制作设置真值派生档位文案", () => {
    assert.equal(
        storyboardRuleSummary({ pacing: "标准", dialogueDensity: "standard", segmentRange: { min: 8, max: 15 }, transitionMode: "smart" }),
        "标准节奏（平均 3.5 秒/镜） · 对白标准 · 剧情段8–15秒 · 转场智能",
    );
    assert.equal(
        storyboardRuleSummary({ pacing: "极快", dialogueDensity: "dense", segmentRange: { min: 4, max: 10 }, transitionMode: "hard" }),
        "极快节奏（平均 2 秒/镜） · 对白密集 · 剧情段4–10秒 · hard",
    );
    // 英文枚举与中文档名等价（同一 PACING_SUMMARY 表）。
    assert.match(storyboardRuleSummary({ pacing: "slow" }), /慢节奏（平均 5\.5 秒\/镜）/);
});

test("storyboardRuleSummary 缺档位时只拼已有项，不编造默认档位", () => {
    assert.equal(storyboardRuleSummary({}), "");
    assert.equal(storyboardRuleSummary({ pacing: "", dialogueDensity: "" }), "");
    assert.equal(storyboardRuleSummary({ segmentRange: { min: 0, max: 0 } }), "");
});
