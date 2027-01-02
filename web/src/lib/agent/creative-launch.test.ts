import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSkillSummary } from "@/services/api/canvas-agent";
import {
    creativeLaunchPrompt,
    DIRECTOR_ASSISTANT_LANGUAGE_RULE,
    DIRECTOR_ASSISTANT_SKILL_NAME,
    LEGACY_DIRECTOR_SKILL_NAME,
    findProjectDirectorAssistantSkill,
    isLegacyDirectorSkillName,
} from "./creative-launch";

function skill(overrides: Partial<AgentSkillSummary> = {}): AgentSkillSummary {
    return {
        name: DIRECTOR_ASSISTANT_SKILL_NAME,
        description: "导演助手",
        path: ".agents/skills/director-assistant/SKILL.md",
        scope: "repo",
        enabled: true,
        managed: true,
        ...overrides,
    };
}

test("导演创作入口切换到 director-assistant，提示词保留用户原文与中文语言规则", () => {
    const text = "钢铁断潮：24秒、16:9，先设计，不生成媒体。";
    const prompt = creativeLaunchPrompt({ id: "steel-tide-test", mode: "drama", text });

    assert.equal(DIRECTOR_ASSISTANT_SKILL_NAME, "director-assistant");
    assert.ok(prompt.endsWith(text));
    assert.match(prompt, /\$director-assistant/);
    assert.match(prompt, /director-assistant 导演助手/);
    assert.doesNotMatch(prompt, /\$acheng-director/);
    assert.doesNotMatch(prompt, /acheng-director/);
    assert.doesNotMatch(prompt, /Acheng 七模块/);
    // 语言规则仍作为完整段落注入一次。
    assert.equal(prompt.split(DIRECTOR_ASSISTANT_LANGUAGE_RULE).length, 2);
    assert.ok(DIRECTOR_ASSISTANT_LANGUAGE_RULE.includes("state_description"));
    assert.ok(DIRECTOR_ASSISTANT_LANGUAGE_RULE.includes("描述性原字段直接使用中文"));
    assert.ok(!prompt.includes("继续遵循对应 Skill/模型合同要求的英文"));
    assert.ok(!prompt.includes("同时填写中文展示字段"));
});

test("findProjectDirectorAssistantSkill 只匹配 repo 范围且启用的 director-assistant", () => {
    const director = skill();
    assert.equal(findProjectDirectorAssistantSkill([director]), director);
    assert.equal(findProjectDirectorAssistantSkill([skill({ enabled: false })]), null);
    assert.equal(findProjectDirectorAssistantSkill([skill({ scope: "user" })]), null);
    assert.equal(findProjectDirectorAssistantSkill([skill({ name: "other" })]), null);
    // 旧 acheng 技能即使存在也不再被当作当前导演技能。
    assert.equal(findProjectDirectorAssistantSkill([skill({ name: LEGACY_DIRECTOR_SKILL_NAME })]), null);
});

test("旧 acheng-director 名称仅保留给历史消息只读识别", () => {
    assert.equal(LEGACY_DIRECTOR_SKILL_NAME, "acheng-director");
    assert.equal(isLegacyDirectorSkillName("acheng-director"), true);
    assert.equal(isLegacyDirectorSkillName("director-assistant"), false);
    assert.equal(isLegacyDirectorSkillName(undefined), false);
});
