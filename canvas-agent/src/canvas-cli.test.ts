import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {once} from "node:events";
import {BackendClient} from "./runtime/backend-client.js";
import {watchRun} from "./canvas-cli.js";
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
