import assert from "node:assert/strict";
import test from "node:test";
import { agentErrorView, humanizeToolFailure, isHermesPromptTimeout, markTimedOutTurns, mergeAgentMessages, mergeUsage, normalizeHistoryMessages, normalizeToolName, productionResultSummary, scopeChatItem, toolDetail, toolName, toolPresentation } from "./agent-event-formatters";

const timeout = "Hermes ACP 请求超时：session/prompt";

test("only the exact timed-out ACP prompt, never a quoted prompt or setup RPC, needs recovery", () => {
    for (const text of [timeout, timeout + "（无进展，已请求取消，执行结果待核对）", "Hermes ACP 请求超时: session/prompt"]) {
        assert.equal(isHermesPromptTimeout({ role: "error", text }), true);
        assert.equal(isHermesPromptTimeout({ role: "user", text }), false);
        assert.deepEqual(agentErrorView(text), { title: "Hermes 响应超时，执行结果待核对", text });
    }
    for (const text of ["Hermes ACP 请求超时：session/new", timeout + "s", "工具错误：" + timeout]) {
        assert.equal(isHermesPromptTimeout({ role: "error", text }), false);
    }
});

test("timeout ends streaming only for that turn, keeping settled receipts and leaving incomplete tools unconfirmed", () => {
    const message = scopeChatItem({ id: "m", role: "assistant", text: "已读到第二场", streamId: "m" }, "hermes-a", "t");
    const pending = scopeChatItem({ id: "p", role: "tool", text: "正在写入", title: "编辑制作稿", detail: { kind: "tool", status: "inProgress", rows: [1] } }, "hermes-a", "t");
    const completed = { ...pending, id: "done", detail: { status: "completed" } };
    const anotherThread = { ...message, threadId: "hermes-b" };
    const anotherTurn = { ...message, turnId: "t2" };
    const after = markTimedOutTurns([message, pending, completed, anotherThread, anotherTurn], "hermes-a", new Set(["t"]));
    assert.equal(after[0].incomplete, true);
    assert.equal(after[0].streamId, undefined);
    assert.deepEqual(after[1].detail, { kind: "tool", status: "unconfirmed", rows: [1] });
    assert.equal(after[1].text, "编辑制作稿");
    assert.deepEqual(after.slice(2), [completed, anotherThread, anotherTurn]);
});

test("repeated reconciliation of a timed-out turn preserves its local text until authoritative data replaces it", () => {
    const user = scopeChatItem({ id: "u", role: "user", text: "提交生成" }, "hermes-a", "t");
    const reply = scopeChatItem({ id: "r", role: "assistant", text: "局部回复", streamId: "r" }, "hermes-a", "t");
    const error = scopeChatItem({ id: "synthetic:error", role: "error", text: timeout }, "hermes-a", "t");
    const snapshot = normalizeHistoryMessages([{ ...user, turnId: "" }, error]);
    const current = [user, reply, { ...reply, id: "other", turnId: "other" }];
    const merged = mergeAgentMessages(snapshot, current, "hermes-a", new Set());
    assert.deepEqual(merged.map(item => item.text), ["提交生成", "局部回复", timeout]);
    assert.equal(merged[1].incomplete, true);
    assert.equal(merged[1].streamId, undefined);
    const repeat = mergeAgentMessages(snapshot, merged, "hermes-a", new Set());
    assert.deepEqual(repeat.map(({ id, text, incomplete }) => [id, text, incomplete]), merged.map(({ id, text, incomplete }) => [id, text, incomplete]));
    const persisted = normalizeHistoryMessages([user, { ...reply, text: "已落盘的片段", incomplete: true }, error]);
    assert.deepEqual(mergeAgentMessages(persisted, merged, "hermes-a", new Set()).map(item => item.text), ["提交生成", "已落盘的片段", timeout]);
    const success = normalizeHistoryMessages([user, { ...reply, text: "完整回复" }]);
    assert.deepEqual(mergeAgentMessages(success, merged, "hermes-a", new Set()).map(item => [item.text, item.incomplete]), [["提交生成", undefined], ["完整回复", undefined]]);
});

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

test("director activity keeps the raw tool ID for live events and recovers older fallback titles", () => {
    const raw = "mcp__studio__drama_set_active_project";
    const detail = toolDetail({ type: "mcp_tool_call", tool: raw }, "completed");
    assert.equal(toolName(raw), "切换当前剧目");
    assert.deepEqual(toolPresentation(toolName(raw), detail), { label: "切换当前剧目", name: raw });
    assert.deepEqual(toolPresentation("调用工具：drama_set_active_project"), { label: "切换当前剧目", name: "drama_set_active_project" });
    assert.deepEqual(toolPresentation("编译结果待审核", { toolName: "production_compile" }), { label: "编译结果待审核", name: "production_compile" });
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
