import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { nonvideoStartupBacklog } from "./nonvideo-startup-backlog.js";

test("startup overflow recovers every captured nonvideo identity once with bounded dispatch", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    for (let i=0;i<345;i++) db.createTask("t"+i, ["canvas-text","canvas-image","canvas-audio","direct-audio"][i%4], {}, {});
    const fast = new Set(db.listStartupRecoveryTasks([],100).map(x=>x.id));
    const overflow = nonvideoStartupBacklog(db,fast);
    db.createTask("after-snapshot","canvas-image",{},{});
    const before = db.listTasks({limit:500}).filter(x=>!fast.has(x.id) && x.id!=="after-snapshot");
    const cancelled = before[0].id;
    db.updateTask(cancelled,{status:"cancelled"});
    const seen = new Set<string>(), active = new Set<string>();
    let peak = 0;
    await overflow.run(async task => {
        assert.ok(!active.has(task.kind));
        assert.ok(!seen.has(task.id)); seen.add(task.id);
        active.add(task.kind); peak=Math.max(peak,active.size);
        await new Promise<void>(r => setImmediate(r));
        active.delete(task.kind); db.updateTask(task.id,{status:"succeeded"});
    },(_id,err) => { throw err; });
    assert.ok(peak<=4); assert.equal(seen.size,244);
    assert.ok(!seen.has("after-snapshot") && !seen.has(cancelled));
    assert.ok([...fast].every(id=>!seen.has(id)));
});
