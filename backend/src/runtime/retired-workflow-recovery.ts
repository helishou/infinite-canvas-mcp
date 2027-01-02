import type { BackendDatabase, RuntimeTask } from "../db.js";
import { readSubmission } from "../engine-contract/submission-outcome.js";

export const retiredWorkflowKind = (kind: string) => kind.startsWith("comfyui:") || kind.startsWith("runninghub:");

const remoteKeys = new Set(["prompt_id", "promptid", "upstreamtaskid", "providerrequestid", "engine_task_id", "enginetaskid", "remotetaskid", "runninghubtaskid", "task_id"]);
function hasRemoteRef(value: unknown, localId: string): boolean {
    if (!value || typeof value !== "object") return false;
    return Object.entries(value).some(([key,item]) =>
        ((remoteKeys.has(key.toLowerCase()) || key.toLowerCase() === "taskid" && item !== localId) && (typeof item === "string" && item.trim() !== "" || typeof item === "number")) || hasRemoteRef(item,localId));
}

/** Only the local legacy observer ends. Never infer provider rejection or permit a retry
 * from absence of an old receipt. Records with evidence require an exact recovery path. */
export function archiveRetiredWithoutReceipt(db: BackendDatabase, id: string) {
    const task: RuntimeTask | null = db.getTask(id);
    if (!task || !retiredWorkflowKind(task.kind) || !["queued","running"].includes(task.status)) return false;
    if (task.params.mediaRecovery || task.outputs?.length || Object.entries(task.result || {}).some(([k,v]) => k !== "submission" && v != null && !(Array.isArray(v) && !v.length && ["media","images","outputs"].includes(k)))) return false;
    const events = db.listTaskEvents(id);
    const evidence = readSubmission(task,events);
    if (evidence?.record.providerRequestId || hasRemoteRef(task.input,id) || hasRemoteRef(task.params,id) || hasRemoteRef(task.result,id)
        || events.some(e => ["submitted","engine_submitted","result","outputs"].includes(e.type) || hasRemoteRef(e.payload,id))) return false;
    const logId = (task.params.canvasBinding as {generationLogId?:string} | undefined)?.generationLogId || "";
    const logged = db.db.prepare(`SELECT 1 FROM generation_logs WHERE (runtime_task_id=? OR id=?)
        AND (status='success' OR trim(outputs_json) <> '[]') LIMIT 1`).get(id,logId);
    if (logged) return false;
    const retired = { localObserver: "retired", remoteOutcome: evidence?.record.outcome || "unconfirmed" };
    db.updateTask(id,{ status:"failed", error:"旧工作流执行器已停用，未找到原单号、产物或恢复检查点。已结束本地跟踪并保留记录，未重新提交。",result:{...task.result, retirement:retired} });
    db.addTaskEvent(id,"local_observer_retired",retired);
    return true;
}
