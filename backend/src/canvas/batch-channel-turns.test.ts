import test from "node:test";
import assert from "node:assert/strict";
import {registerBatchChannel,withBatchChannel} from "./batch-channel-turns.js";
test("foreign tasks wait outside the ordinary channel semaphore until active batch releases",async()=>{
    const base="http://127.0.0.1:9921";const order:string[]=[];
    const close=registerBatchChannel(base,"A");
    await withBatchChannel(base,"A",async()=>{order.push("A1");});
    const foreign=withBatchChannel(base,undefined,async()=>{order.push("single");});
    await withBatchChannel(base,"A",async()=>{order.push("A2");});
    assert.deepEqual(order,["A1","A2"]);
    close();await foreign;assert.deepEqual(order,["A1","A2","single"]);
});
