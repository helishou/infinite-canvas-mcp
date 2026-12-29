import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CanvasEngineClient } from "./engine-client.js";
test("strict gateway discovery requires zero text-call proof; video/image body propagate immutable mode", async t=>{
    const calls:{route:string;method:string;body?:any}[]=[];
    const server=http.createServer((req,res)=>{
        const chunks:Buffer[]=[];
        req.on("data",chunk=>chunks.push(chunk));
        req.on("end",()=>{
            const url=new URL(req.url!,"http://127.0.0.1");
            const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):undefined;
            calls.push({route:req.url!,method:req.method!,body});
            res.setHeader("Content-Type","application/json");
            if(url.pathname==="/v1/models/fixed")res.end(JSON.stringify({id:"fixed",execution_only:{allowed:true,textCalls:0},media_inputs:{images:[],videos:[],audios:[]}}));
            else if(url.pathname==="/v1/models/legacy")res.end(JSON.stringify({id:"legacy"}));
            else if(url.pathname==="/v1/models/llm")res.end(JSON.stringify({id:"llm",routing_mode:"llm",execution_only:{allowed:true,textCalls:0}}));
            else if(url.pathname==="/v1/videos")res.end(JSON.stringify({id:"vid-fixture"}));
            else if(url.pathname==="/v1/images/generations")res.end(JSON.stringify({task_id:"image-fixture",data:[{url:"/fixture.png"}]}));
            else {res.statusCode=500;res.end("{}");}
        });
    });
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
    const client=new CanvasEngineClient("http://127.0.0.1:"+(server.address() as any).port);
    const strict={referenceCount:0,executionOnly:true};
    await assert.rejects(()=>client.modelInfo("legacy",strict),/未确认纯执行/);
    await assert.rejects(()=>client.modelInfo("llm",strict),/未确认纯执行/);
    assert.equal((await client.modelInfo("fixed",strict)).executionOnlyAllowed,true);
    await client.createVideo({model:"fixed",prompt:"  Exact author prompt\n",fields:{},executionOnly:true});
    await client.generateImages({model:"fixed",prompt:"Exact image prompt",fields:{},executionOnly:true});
    assert.deepEqual(calls.filter(row=>row.method==="POST").map(row=>[row.route,row.body.executionOnly,row.body.prompt]),[
        ["/v1/videos",true,"  Exact author prompt\n"],["/v1/images/generations",true,"Exact image prompt"]
    ]);
    assert.equal(calls.some(row=>row.route.includes("/chat/completions")),false);
});
