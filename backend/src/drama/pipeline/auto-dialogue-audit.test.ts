import assert from "node:assert/strict";
import test from "node:test";
import { automaticDialogueAuditEnabled, automaticDialogueAuditIntent, canStartAutomaticDialogueAudit } from "./auto-dialogue-audit.js";
import type { JobRow } from "../pipeline-store.js";
const job = { kind:"render",status:"succeeded",episode_id:"e",task_id:"concat",attempts_json:JSON.stringify([{result:{taskId:"concat",storageKey:"video:final"}}]) } as JobRow;

test("automatic ASR is explicitly enabled only for CPU; missing exact success receipt is never admitted", () => {
    assert.equal(automaticDialogueAuditEnabled({}), false);
    assert.equal(automaticDialogueAuditEnabled({WHISPER_AUTO_AUDIT:"1"}), false);
    assert.equal(automaticDialogueAuditEnabled({WHISPER_AUTO_AUDIT:"1",WHISPER_DEVICE:"cpu"}), true);
    assert.deepEqual(automaticDialogueAuditIntent(job), {renderTaskId:"concat",storageKey:"video:final"});
    assert.equal(automaticDialogueAuditIntent({...job,status:"running"}), undefined);
    assert.equal(automaticDialogueAuditIntent({...job,task_id:"new"}), undefined);
    assert.equal(automaticDialogueAuditIntent({...job,attempts_json:"not JSON"}), undefined);
    const intent = automaticDialogueAuditIntent(job)!;
    assert.equal(canStartAutomaticDialogueAudit({status:"running"}, false, job, intent), true);
    assert.equal(canStartAutomaticDialogueAudit({status:"paused"}, false, job, intent), false);
    assert.equal(canStartAutomaticDialogueAudit({status:"running"}, true, job, intent), false);
    assert.equal(canStartAutomaticDialogueAudit({status:"running"}, false, job, {...intent,storageKey:"other"}), false);
});
