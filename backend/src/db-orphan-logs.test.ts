import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "./db.js";

test("孤儿生成日志核对：无任务与未同步到终态的旧 queued 日志关闭，活跃任务与新派发保留", () => {
    const db = new BackendDatabase(":memory:");
    try {
        const old = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
        const mk = (nodeId: string, runtimeTaskId?: string) => db.createGenerationLog({
            projectId: "project", nodeId, segmentId: `clip-${nodeId}`, status: "queued", platform: "h3",
            ...(runtimeTaskId ? { runtimeTaskId } : {}), startedAt: old, references: [], inputCounts: {}, durationMs: 0, outputs: [],
        });
        mk("node-a");                       // 从未绑定任务 → 孤儿
        mk("node-b", "task-alive");         // 任务还在排队 → 保留
        mk("node-c", "task-done");          // 任务终态：updateTask 会把日志同步成 success（非孤儿路径）
        mk("node-d");                       // 新创建（宽限期内）→ 保留
        db.db.prepare("UPDATE generation_logs SET created_at = ? WHERE node_id IN ('node-a','node-b','node-c','node-d')").run(old);
        db.db.prepare("UPDATE generation_logs SET created_at = ? WHERE node_id = 'node-d'").run(new Date().toISOString());
        db.createTask("task-alive", "comfyui:minimax-h3", { projectId: "project" }, {});
        db.createTask("task-done", "comfyui:minimax-h3", { projectId: "project" }, {});
        db.updateTask("task-done", { status: "succeeded" });
        // 模拟进程在任务终态同步前被打断：日志仍停在 queued，但任务已 succeeded。
        db.db.prepare("UPDATE generation_logs SET status = 'queued' WHERE node_id = 'node-c'").run();
        const closed = db.reconcileStaleGenerationLogs();
        assert.equal(closed, 2);
        assert.equal(db.listGenerationLogs({ projectId: "project", nodeId: "node-a" })[0].status, "cancelled");
        assert.equal(db.listGenerationLogs({ projectId: "project", nodeId: "node-c" })[0].status, "cancelled");
        assert.equal(db.listGenerationLogs({ projectId: "project", nodeId: "node-b" })[0].status, "queued");
        assert.equal(db.listGenerationLogs({ projectId: "project", nodeId: "node-d" })[0].status, "queued");
        assert.ok(String(db.listGenerationLogs({ projectId: "project", nodeId: "node-a" })[0].error).includes("调度孤儿"));
    } finally {
        db.close();
    }
});
