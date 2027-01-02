import test from "node:test";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import {holdEngineBatchQueue} from "./engine-batch-lease.js";
import type {CanvasEngineClient} from "./engine-client.js";
test("batch lease deduplicates members, renews while waiting, and stops before release",async()=>{
    const seen:string[]=[];
    const client={batchGatewayBase:()=>"http://127.0.0.1:9977",renewCanvasBatch:async(id:string)=>{seen.push("renew:"+id);return true;},releaseCanvasBatch:async(id:string)=>{seen.push("release:"+id);return true;}} as unknown as CanvasEngineClient;
    const hold=await holdEngineBatchQueue([{binding:{id:"a"},client},{binding:{id:"a"},client}],10);
    assert.deepEqual([...hold.protectedIds],["a"]);
    await sleep(30);await hold.release();await hold.release();
    assert.equal(seen.filter(s=>s==="release:a").length,1);assert.ok(seen.filter(s=>s==="renew:a").length>=2);
    const n=seen.length;await sleep(30);assert.equal(seen.length,n);
});
