import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {once} from "node:events";
import {BackendClient} from "./runtime/backend-client.js";
import {watchRun,watchDelivery} from "./canvas-cli.js";
test("watch uses matching events, reads persisted state, ignores unrelated runs",async t=>{
    let reads=0,stream: http.ServerResponse|undefined,status="running";
    const server=http.createServer((req,res)=>{
        assert.equal(req.headers.authorization,"Bearer test");
        if(req.url==="/events"){
            res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();stream=res;
            res.write('event: events.sync\ndata: {"cursor":"initial","reset":true}\n\n');
        }else{
            assert.equal(req.url,"/drama/episodes/ep/production/batches/r");reads++;
            res.setHeader("content-type","application/json");
            res.end(JSON.stringify({ok:true,run:{runId:"r",episodeId:"ep",status,targets:["segment:s"]}}));
        }
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{stream?.end();server.closeAllConnections();server.close();});
    const client=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    const values:any[]=[];
    const completed=watchRun(client,{kind:"episode",id:"ep",runId:"r"},receipt=>{
        values.push(receipt);
        if(values.length===1){status="succeeded";
            for(const runId of ["other","r"]){stream!.write("event: drama-production.updated\ndata: "+JSON.stringify({type:"drama-production.updated",entityId:"ep",payload:{runId}})+"\n\n");}
        }
    });
    assert.equal((await completed as any).run.status,"succeeded");
    assert.equal(reads,2);assert.equal(values.length,2);
});

test("episode delivery watch ignores other run events and exits on persisted blocking or completion",async t=>{
    let reads=0,stream:http.ServerResponse|undefined,render="queued",settled=0;
    const server=http.createServer((req,res)=>{
        if(req.url==="/events"){
            res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();stream=res;
            res.write('event: events.sync\ndata: {"cursor":"initial","reset":true}\n\n');return;
        }
        assert.equal(req.url,"/drama/drama/pipeline/status?view=episode_progress&episodeId=ep");
        reads++;res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true,progress:{operationId:"delivery1",render,counts:{succeeded:settled}}}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{stream?.end();server.closeAllConnections();server.close();});
    const api=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    const updates:any[]=[];
    const send=(type:string,entityId:string,operationId?:string)=>stream!.write("event: "+type+"\ndata: "+JSON.stringify({type,entityId,operationId})+"\n\n");
    const outcome=await watchDelivery(api,{dramaId:"drama",episodeId:"ep",operationId:"delivery1"},receipt=>{
        updates.push(receipt);
        if(updates.length===1){
            send("production.run.completed","ep","other");send("production.segment-video.settled","other-episode");
            settled=1;send("production.segment-video.settled","ep");
        }else if(updates.length===2){
            render="succeeded";send("production.run.completed","ep","delivery1");
        }
    });
    assert.equal(outcome.progress?.render,"succeeded");assert.equal(reads,3);assert.equal(updates.length,3);
});
