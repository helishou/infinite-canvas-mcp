import assert from "node:assert/strict";
import test from "node:test";
import { humanizeToolFailure, mergeUsage, normalizeToolName, productionResultSummary, toolName } from "./agent-event-formatters";

test("partial usage.updated keeps the last real cached/output counts", () => {
    // Hermes 的 ACP usage_update 只带上下文输入量；缺的字段不能补成 0。
    const previous = { input: 1200, cached: 800, output: 640 };
    const merged = mergeUsage(previous, { type: "usage.updated", usage: { input_tokens: 342464 } });
    assert.deepEqual(merged, { input: 342464, cached: 800, output: 640 });
});

test("full usage.updated from turn end replaces every field", () => {
    const previous = { input: 1200, cached: 800, output: 640 };
    const merged = mergeUsage(previous, { type: "usage.updated", usage: { input_tokens: 300000, cached_input_tokens: 210000, output_tokens: 1900 } });
    assert.deepEqual(merged, { input: 300000, cached: 210000, output: 1900 });
});

test("explicit zero from a real receipt is respected", () => {
    const previous = { input: 1200, cached: 800, output: 640 };
    const merged = mergeUsage(previous, { type: "usage.updated", usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 0 } });
    assert.deepEqual(merged, { input: 900, cached: 0, output: 0 });
});

test("first usage.updated without previous numbers reports what it has", () => {
    const merged = mergeUsage(null, { type: "usage.updated", usage: { input_tokens: 512 } });
    assert.deepEqual(merged, { input: 512, cached: 0, output: 0 });
});

test("MCP 前缀被剥掉，制作台工具显示中文动作而不是那串 hash id", () => {
    // 截图里的原样名字：mcp__editor_infinite_canvas_ab32f568__production_get_contract
    const raw = "mcp__editor_infinite_canvas_ab32f568__production_get_contract";
    assert.equal(normalizeToolName(raw), "production_get_contract");
    assert.equal(toolName(raw), "读取制作合同");
    assert.equal(toolName("mcp__canvas__canvas_apply_ops"), "画布操作");
    // 复合工具名（web__run）只剥 MCP 前缀，不能把 web 段吃掉。
    assert.equal(normalizeToolName("mcp__srv__web__run"), "web__run");
    assert.equal(toolName("mcp__srv__web__run"), "搜索资料");
});

test("不认识的新工具至少显示裸名，不再带 mcp 服务器前缀", () => {
    const raw = "mcp__editor_infinite_canvas_deadbeef__brand_new_tool";
    assert.equal(toolName(raw), "调用工具：brand_new_tool");
    assert.equal(toolName(""), "工具操作");
});

test("制作台回执摘要说清改了什么：版本 / 段数 / 剧情段 / 诊断", () => {
    const receipt = {
        ok: true,
        revision: 12,
        production: {
            revision: 12,
            published: { version: 3 },
            draft: { director: { source: { segments: [{ id: "s1" }, { id: "s2" }, { id: "s3" }] } }, clipGroups: [{ id: "c1" }, { id: "c2" }] },
        },
        diagnostics: [{ code: "A" }, { code: "B" }],
    };
    assert.equal(productionResultSummary(receipt), "第 12 版 · 已发布 v3 · 3 段 · 2 个剧情段");
});

test("回执里没有可说的字段就返回空串，不编造", () => {
    assert.equal(productionResultSummary({ ok: true }), "");
    assert.equal(productionResultSummary(null), "");
    assert.equal(productionResultSummary("done"), "");
});

test("失败正文不再显示 mcp hash 外壳，直接给中文动作 + 真实原因", () => {
    const raw = 'mcp__editor_infinite_canvas_042dc42f__production_edit failed: {"ok":false,"traceId":"x","error":{"code":"INVALID_OPERATION","message":"第 1 个操作（patch_director_source）失败：表演轨道 body_hands 的 start/end 必须是整数帧","recoverable":true,"issues":[{"code":"INVALID_OPERATION","message":"第 1 个操作（patch_director_source）失败：表演轨道 body_hands 的 start/end 必须是整数帧"}]}}';
    const text = humanizeToolFailure(raw);
    assert.equal(text, "编辑制作稿失败：第 1 个操作（patch_director_source）失败：表演轨道 body_hands 的 start/end 必须是整数帧");
    assert.equal(humanizeToolFailure("普通错误原文"), "普通错误原文");
});
