import type { RequestHandler } from "express";
import type { DatabaseSync } from "node:sqlite";

/** 等上游的未提交作业会在每次轮询刷新 updated_at。它没有驻留执行器，不应把开发重载永久挡住。 */
export function prepareReloadJobCheck(db: DatabaseSync) {
    return db.prepare(`SELECT 1 FROM drama_pipeline_jobs
        WHERE status IN ('queued','running') AND updated_at >= ?
          AND NOT (status='queued' AND task_id IS NULL AND started_at IS NULL
            AND CASE WHEN json_valid(payload_json) THEN
                COALESCE(json_extract(payload_json,'$.lastDependencyWait'),'') <> ''
                AND json_extract(payload_json,'$.videoSubmission') IS NULL
                AND json_extract(payload_json,'$.renderSubmissionPending') IS NULL
                AND json_extract(payload_json,'$.recoveryTaskId') IS NULL
                AND json_extract(payload_json,'$.directWrite') IS NULL
                AND json_extract(payload_json,'$.renderKey') IS NULL
                AND json_extract(payload_json,'$.renderInput') IS NULL
                AND json_extract(payload_json,'$.renderRecoveryTaskId') IS NULL
                AND json_extract(payload_json,'$.renderRecoveryStorageKey') IS NULL
                AND json_extract(payload_json,'$.promptSubmissionId') IS NULL
                AND json_extract(payload_json,'$.receiptMissingForTaskId') IS NULL
                AND json_extract(payload_json,'$.submissionReviewForTaskId') IS NULL
                AND json_extract(payload_json,'$.awaitingObservationForTaskId') IS NULL
            ELSE 0 END)
        LIMIT 1`);
}

/** Dev-only mutation fence: idle check and closing the gate happen in one tick. */
export function createDevReloadGate(): {
    readonly middleware: RequestHandler;
    readonly mutationsInFlight: number;
    tryReload(busy: () => boolean): boolean;
} {
    let mutations = 0;
    let draining = false;
    const middleware: RequestHandler = (req, res, next) => {
        if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
        if (draining) { res.status(503).json({ ok: false, error: "Backend 正在开发重载，请保留编辑并等待重连" }); return; }
        mutations++;
        let finished = false;
        const finish = () => { if (!finished) { finished = true; mutations--; } };
        res.once("finish", finish);
        res.once("close", finish);
        next();
    };
    return {
        middleware,
        get mutationsInFlight() { return mutations; },
        tryReload: (busy: () => boolean) => {
            if (draining || mutations || busy()) return false;
            draining = true;
            return true;
        },
    };
}
