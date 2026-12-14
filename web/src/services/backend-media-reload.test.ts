import test from "node:test";
import assert from "node:assert/strict";
import { uploadBackendMedia } from "./backend-api";

const reloadBody = {
    ok: false,
    code: "BACKEND_RELOADING",
    error: "Backend 正在开发重载，等待 10000ms 后仍未就绪；稍后可沿原 operationId/taskId 恢复。",
};
const media = { storageKey: "image:paste", url: "/media/image%3Apaste", mimeType: "image/png", bytes: 3, width: null, height: null, durationMs: null };

function respond(status: number, body: unknown): Response {
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

test("上传遇到开发重载 503 时自动重试，重载结束即成功", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
        calls += 1;
        return calls <= 2 ? respond(503, reloadBody) : respond(200, { ok: true, media });
    }) as typeof fetch;
    try {
        const result = await uploadBackendMedia({ name: "paste.png", blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) });
        assert.equal(result.storageKey, "image:paste");
        assert.equal(calls, 3, "两次重载回执后第三次成功");
    } finally {
        globalThis.fetch = original;
    }
});

test("重载等待全部用尽后如实报错，不把失败伪装成成功", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; return respond(503, reloadBody); }) as typeof fetch;
    try {
        await assert.rejects(
            uploadBackendMedia({ name: "paste.png", blob: new Blob([new Uint8Array([1, 2, 3])]) }),
            /HTTP 503.*正在开发重载/,
        );
        assert.equal(calls, 4, "首次加三次重试");
    } finally {
        globalThis.fetch = original;
    }
});

test("非重载类 503（结果未知）不自动重试，避免重复落库", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
        calls += 1;
        return respond(503, { ok: false, code: "BACKEND_OUTCOME_UNKNOWN", outcomeUnknown: true, error: "Backend 重载中，写入结果未知" });
    }) as typeof fetch;
    try {
        await assert.rejects(uploadBackendMedia({ name: "paste.png", blob: new Blob([new Uint8Array([1, 2, 3])]) }), /HTTP 503/);
        assert.equal(calls, 1);
    } finally {
        globalThis.fetch = original;
    }
});
