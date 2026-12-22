import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {BackendEventBus} from "../events.js";
import {HOSTED_RUN_NOTICE_SCHEMA as ddl,recordHostedRunNotice as save,publishHostedRunNotice as notify,readHostedRunNotices as read} from "./hosted-run-notices.js";

test("outbox commits atomically, deduplicates terminal notifications, tolerates reconnect and isolates owners",t=>{
    const dir=mkdtempSync(path.join(os.tmpdir(),"hosted-outbox-")),file=path.join(dir,"test.db");
    let db=new DatabaseSync(file); t.after(()=>{db.close();rmSync(dir,{force:true,recursive:true});});
    db.exec(ddl);
    const b={episodeId:"ep-a",runId:"run",status:"running",hosted:{clips:[{targetId:"C",status:"blocked"}]}};
    assert.equal(save(db,null,b),undefined);db.exec("BEGIN");
    const transient=save(db,b,{...b,status:"failed"});assert.ok(transient);db.exec("ROLLBACK");
    assert.equal(read(db,"ep-a","run").events.length,0);
    const blocked=save(db,b,{...b,status:"failed"})!;assert.equal(blocked.type,"blocked");assert.deepEqual(blocked.blockedTargetIds,["C"]);
    assert.equal(save(db,null,{...b,status:"failed"}),undefined);db.close();db=new DatabaseSync(file);db.exec(ddl);
    assert.equal(save(db,null,{...b,status:"failed"}),undefined);
    assert.equal(read(db,"ep-foreign","run").events.length,0);assert.deepEqual(read(db,"ep-a","run").events,[blocked]);
    // A restart between COMMIT and transient bus publish cannot erase the durable notice.
    assert.equal(save(db,b,b),undefined);
    const completed=save(db,b,{...b,status:"succeeded",hosted:{clips:[{targetId:"C",status:"succeeded"}]}})!;
    const bus=new BackendEventBus();const hints:string[]=[];bus.subscribe(e=>hints.push(e.type));notify(bus,completed);notify(bus,undefined);
    assert.deepEqual(hints,["production.hosted.notice"]);assert.deepEqual(read(db,"ep-a","run",blocked.cursor).events,[completed]);
    assert.equal(read(db,"ep-a","run",completed.cursor).events.length,0);assert.throws(()=>read(db,"ep-a","run",-1));
});
