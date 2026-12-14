import assert from "node:assert/strict";
import test from "node:test";
import { AcpRpcError, acpRpcErrorMessage, isRecoverableFinishError, toolFailureReason, turnTextRecoverable } from "./hermes-client.js";

const acpFailedFrame = (text: string) => ({
    status: "failed",
    content: [{ type: "content", content: { type: "text", text } }],
});

test("ACP 嵌套 content 块的失败原因能读出来", () => {
    const reason = "mcp__infinite_canvas__drama_stage_status failed: MCP server 'infinite-canvas' is not connected";
    assert.equal(toolFailureReason(acpFailedFrame(reason)), reason);
});

test("剧目未选定的业务错误原样显示，不再退回通用文案", () => {
    const reason = "mcp__editor_infinite_canvas_a0db7f05__drama_stage_status failed: PROJECT_SELECTION_REQUIRED 当前网页活动画布没有所属剧目";
    assert.equal(toolFailureReason(acpFailedFrame(reason)), reason);
});

test("确实没有原因时才用兜底文案", () => {
    assert.match(toolFailureReason({ status: "failed" }), /没有返回失败原因/);
});

test("ACP Internal error 带 data.details 时透传真因，不只剩一句 Internal error", () => {
    const message = acpRpcErrorMessage({ code: -32603, message: "Internal error", data: { details: "session local-xxx not found" } });
    assert.match(message, /Internal error/);
    assert.match(message, /code=-32603/);
    assert.match(message, /session local-xxx not found/);
});

test("ACP 错误没有 data 时不拼空括号", () => {
    assert.equal(acpRpcErrorMessage({ message: "Hermes ACP 请求超时：session/prompt" }), "Hermes ACP 请求超时：session/prompt");
});

test("收尾恢复：-32603 + 末段文本完整 + 工具全部终态时可恢复", () => {
    const doneTool = new Map([["call-1", { status: "completed" }], ["call-2", { status: "failed" }]]);
    assert.equal(isRecoverableFinishError(new AcpRpcError("Internal error（code=-32603 details=x）", -32603, { details: "x" })), true);
    assert.equal(turnTextRecoverable({ messageText: "继续核对完成：第4集已打开制作画布。", tools: doneTool }), true);
});

test("收尾不恢复：非 -32603（超时/断连）即使文本完整也仍失败", () => {
    assert.equal(isRecoverableFinishError(new Error("Hermes ACP 请求超时：session/prompt")), false);
    assert.equal(isRecoverableFinishError(new AcpRpcError("Invalid params（code=-32602）", -32602)), false);
});

test("收尾不恢复：文本不完整或工具在途时保持失败（中间句不得冒充最终文本）", () => {
    assert.equal(turnTextRecoverable({ messageText: "  ", tools: new Map() }), false);
    assert.equal(turnTextRecoverable({ messageText: "继续核对中", tools: new Map([["call-1", { status: "in_progress" }]]) }), false);
    assert.equal(turnTextRecoverable({ messageText: "继续核对中", tools: new Map([["call-1", { status: "pending" }]]) }), false);
});
