// Test helper: the parent kills this OS process after source COMMIT, before notifying subscribers.
import { BackendDatabase } from "../src/db.js";
const [file,projectId,nodeId] = process.argv.slice(2);
if (!process.send || !file || !projectId || !nodeId) throw new Error("requires projection test fixture and parent IPC");
const db = new BackendDatabase(file);
db.db.exec("CREATE TRIGGER hold_projection AFTER INSERT ON shared_asset_projection_jobs BEGIN UPDATE shared_asset_projection_jobs SET due=9007199254740991 WHERE event_id=new.event_id AND target=new.target; END;");
db.onCanvasCommit(commit => {
    if (commit.operationId !== "hard-exit-source") return;
    // Keep the helper alive with an independently controlled process boundary, never close SQLite cleanly.
    process.send!("after-commit");
    setInterval(()=>{},60_000);
});
db.applyCanvasProjectOperations(projectId,undefined,[{type:"update_node",id:nodeId,metadata:{
    characterImages:[{url:"/media/hard-exit-new",storageKey:"hard-exit-new"}],characterPrimaryIndex:0,
}}],{operationId:"hard-exit-source"});
