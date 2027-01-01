import type { BackendDatabase } from "../db.js";
import type { Stores } from "./types.js";

/** 任务 store：任务生命周期 + 事件流。 */
export function createTaskStore(db: BackendDatabase): Stores["tasks"] {
    return {
        create: (kindOrId, inputOrKind, paramsOrInput, maybeParams) => db.createTask(kindOrId, inputOrKind, paramsOrInput, maybeParams),
        get: (id) => db.getTask(id),
        getTombstone: (id) => {
            const t = db.getTaskTombstone(id);
            return t ? { taskId: t.taskId, terminalStatus: t.terminalStatus, prunedAt: t.prunedAt } : null;
        },
        createFolderProductionRun: (...args)=>db.createFolderProductionRun(...args),
        folderProductionRun: (...args)=>db.folderProductionRun(...args),
        listFolderProductionRuns: (...args)=>db.listFolderProductionRuns(...args),
        controlFolderProductionRun: (...args)=>db.controlFolderProductionRun(...args),
        updateFolderProductionTarget: (...args)=>db.updateFolderProductionTarget(...args),
        finishFolderProductionRun: (...args)=>db.finishFolderProductionRun(...args),
        folderCaptureIntent: id=>db.folderCaptureIntent(id),
        reserveFolderCaptureIntent: input=>db.reserveFolderCaptureIntent(input),
        listPendingFolderBatchReportIds: (after,limit)=>db.listPendingFolderBatchReportIds(after,limit),
        listFolderCapturePending: limit=>db.listFolderCapturePending(limit),
        listFolderCaptureIntents: scope=>db.listFolderCaptureIntents(scope),
        settleFolderCaptureIntent: (...args)=>db.settleFolderCaptureIntent(...args),
        folderAdmission: id=>db.folderAdmission(id),
        reserveFolderAdmission: (...args)=>db.reserveFolderAdmission(...args),
        closeFolderAdmission: (...args)=>db.closeFolderAdmission(...args),
        list: (filter) => db.listTasks(filter),
        listPendingEngineBatchJournalIds: (afterId,limit) => db.listPendingEngineBatchJournalIds(afterId,limit),
        listParkedVideoReviewIds: (afterId, limit) => db.listParkedVideoReviewIds(afterId, limit),
        modelUsage: () => db.listCanvasTaskModelUsage(),
        listSummaries: (filter) => db.listTaskSummaries(filter),
        update: (id, patch) => {
            const task = db.updateTask(id, patch);
            if (patch.status) db.addTaskEvent(id, `status:${patch.status}`, { taskId: id, status: patch.status });
            return task;
        },
        transitionH3: (id, expectedStatus, expectedRevision, patch, event) => db.transitionH3Task(id, expectedStatus, expectedRevision, patch, event),
        cancel(id) {
            const task = db.getTask(id);
            if (!task) throw new Error(`Task not found: ${id}`);
            if (task.status !== "queued" && task.status !== "running") throw new Error(`任务状态 ${task.status} 不可取消`);
            const updated = db.updateTask(id, { status: "cancelled" });
            db.addTaskEvent(id, "cancelled", { taskId: id });
            return updated;
        },
        events: (id, after = 0) => db.listTaskEvents(id, after),
        addEvent: (id, type, payload) => db.addTaskEvent(id, type, payload),
    };
}
