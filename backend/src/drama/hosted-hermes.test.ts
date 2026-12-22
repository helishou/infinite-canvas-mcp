import assert from "node:assert/strict";
import test from "node:test";
import {createHmac,randomBytes} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import http from "node:http";
import {mkdtempSync,rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import {setTimeout as wait} from "node:timers/promises";
import {BackendEventBus} from "../events.js";
import {HOSTED_RUN_NOTICE_SCHEMA,recordHostedRunNotice,publishHostedRunNotice,readHostedRunNotices} from "./hosted-run-notices.js";
import {startHostedHermes} from "./hosted-hermes.js";
import {readHermesRoute,publicV4,hermesHeaders} from "./hosted-hermes-transport.js";

const eventually=async(f:()=>boolean)=>{for(let i=0;i<400;i++){if(f())return;await wait(10);}assert.fail("timed out awaiting local delivery");};
test("outbox delivers only committed terminal notices; authenticated ID survives lost response, SQLite restart and secret rotation",async t=>{
    const dir=mkdtempSync(path.join(os.tmpdir(),"hermes-outbox-")),file=path.join(dir,"db");
    let db=new DatabaseSync(file);db.exec(HOSTED_RUN_NOTICE_SCHEMA);
    const bus=new BackendEventBus(), accepted=new Set<string>(), posted:{id:string;payload:any;body:string}[]=[], errors:string[]=[];
    let key=randomBytes(32),mode="disconnect",bad=0;
    const sink=http.createServer(async(req,res)=>{
        const parts:Buffer[]=[];for await(const chunk of req)parts.push(chunk);const body=Buffer.concat(parts), ts=String(req.headers["webhook-timestamp"]),id=String(req.headers["webhook-id"]);
        const sig="v1,"+createHmac("sha256",key).update(Buffer.concat([Buffer.from(id+"."+ts+"."),body])).digest("base64");
        if(req.url!=="/webhooks/canvas" || sig!==req.headers["webhook-signature"] || Math.abs(Date.now()/1000-Number(ts))>300){bad++;res.writeHead(401).end();return;}
        const payload=JSON.parse(body.toString());posted.push({id,payload,body:body.toString()});
        res.setHeader("content-type","application/json");
        if(mode==="ignored"){res.writeHead(200).end(JSON.stringify({status:"ignored"}));return;}
        if(mode==="redirect"){res.writeHead(302,{Location:"/unapproved"}).end();return;}
        if(mode==="wrongID"){res.writeHead(202).end(JSON.stringify({status:"accepted",delivery_id:"wrong"}));return;}
        const duplicate=accepted.has(id);accepted.add(id);
        if(mode==="disconnect"){res.socket?.destroy();return;}
        res.writeHead(duplicate?200:202).end(JSON.stringify({delivery_id:id,status:duplicate?"duplicate":"accepted"}));
    });
    sink.listen(0,"127.0.0.1");await once(sink,"listening");
    const env={CANVAS_HERMES_WEBHOOK_ENABLED:"true",CANVAS_HERMES_WEBHOOK_URL:"http://127.0.0.1:"+(sink.address() as {port:number}).port+"/webhooks/canvas",CANVAS_HERMES_WEBHOOK_SECRET:"whsec_"+key.toString("base64")};
    let now=Date.now(),bridge={stop(){}};
    t.after(async()=>{bridge.stop();db.close();sink.closeAllConnections();await new Promise<void>(r=>sink.close(()=>r()));rmSync(dir,{recursive:true,force:true});});
    const start=()=>startHostedHermes(db,bus,{env,now:()=>now,log:s=>errors.push(s)});
    const notice=(status:string,runId="run",rollback=false,publish=true)=>{
        db.exec("BEGIN");const n=recordHostedRunNotice(db,null,{episodeId:"episode",runId,status,hosted:{clips:[{targetId:"private prompt",status:status==="failed"?"blocked":"succeeded"}],composition:{status:"completed",storageKey:"private.mp4"}}});
        db.exec(rollback?"ROLLBACK":"COMMIT");if(publish&&!rollback)publishHostedRunNotice(bus,n);return n;
    };
    const latest=()=>db.prepare("SELECT state,attempts,http_status FROM hosted_hermes_deliveries ORDER BY notice_cursor DESC LIMIT 1").get();
    notice("succeeded","before_enable");
    bridge=startHostedHermes(db,bus,{env:{}});notice("succeeded","disabled");await wait(30);assert.equal(posted.length,0);bridge.stop();
    bridge=start();notice("pending");notice("running");notice("paused");notice("failed","rolled-back",true);await wait(30);assert.equal(posted.length,0);
    const blocked=notice("failed")!;publishHostedRunNotice(bus,blocked);await eventually(()=>latest()?.attempts===1);
    assert.equal(latest()?.state,"pending");assert.equal(accepted.size,1);assert.equal(posted[0].payload.event_type,"canvas.hosted.blocked");
    bridge.stop();db.close();db=new DatabaseSync(file);now+=6000;key=randomBytes(32);env.CANVAS_HERMES_WEBHOOK_SECRET="whsec_"+key.toString("base64");mode="ack";
    bridge=start();await eventually(()=>latest()?.state==="duplicate");assert.equal(posted.length,2);assert.equal(posted[0].id,posted[1].id);assert.equal(posted[0].body,posted[1].body);assert.equal(accepted.size,1);
    notice("running");notice("succeeded");await eventually(()=>latest()?.state==="accepted");assert.equal(accepted.size,2);
    assert.deepEqual(readHostedRunNotices(db,"episode","run").events.map(e=>e.hermesGateway),[
        {state:"duplicate",attempts:2,httpStatus:200},{state:"accepted",attempts:1,httpStatus:202}]);
    assert.deepEqual(readHostedRunNotices(db,"other","run").events,[]);
    assert.equal(posted.at(-1)!.payload.action,"review_completion");assert.equal(posted.at(-1)!.payload.episode_id,"episode");
    assert.equal(posted.at(-1)!.payload.delivery_id,posted.at(-1)!.id);assert.doesNotMatch(JSON.stringify(posted),/private|disabled|rolled-back|before_enable/);
    mode="ignored";notice("failed","look in private URL here");await eventually(()=>latest()?.state==="ignored");assert.match(posted.at(-1)!.payload.run_id,/^ref:[a-f0-9]{64}$/);
    mode="redirect";notice("failed","another");await eventually(()=>latest()?.http_status===302);assert.equal(latest()?.state,"pending");assert.equal(bad,0);
    mode="wrongID";notice("failed","wrong-ack");await eventually(()=>latest()?.http_status===202);assert.equal(latest()?.state,"pending");
    assert.ok(errors.includes("filtered_by_gateway"));assert.ok(errors.includes("retry_scheduled"));
    bridge.stop();bridge=startHostedHermes(db,bus,{env:{}});notice("succeeded","during-disabled");bridge.stop();now+=5000;const count=posted.length;bridge=start();await wait(50);assert.equal(posted.length,count);
    bridge.stop();notice("succeeded","before-new-destination",false,false);env.CANVAS_HERMES_WEBHOOK_URL=env.CANVAS_HERMES_WEBHOOK_URL.replace("canvas","other");bridge=start();await wait(40);assert.equal(posted.length,count);
});
test("only fixed webhook routes can be configured; local HTTP or public IPv4 HTTPS; no arbitrary redirect, query or weak key",()=>{
    const raw="local-test-shared-key-unrelated-to-any-account";
    const base={CANVAS_HERMES_WEBHOOK_ENABLED:"true",CANVAS_HERMES_WEBHOOK_SECRET:raw};
    for(const url of ["http://public.example/webhooks/r","https://169.254.169.254/webhooks/r","https://[::ffff:127.0.0.1]/webhooks/r","https://name:pass@public.example/webhooks/r","https://public.example/webhooks/r?to=x","https://public.example/private","https://public.example/webhooks/r#extra"])
        assert.throws(()=>readHermesRoute({...base,CANVAS_HERMES_WEBHOOK_URL:url}),/invalid_endpoint/);
    for(const ip of ["127.0.0.1","192.168.1.1","198.18.0.1","169.254.1.1","10.0.1.1","0.0.0.0","198.51.100.1","172.16.0.1","100.64.0.1"])assert.equal(publicV4(ip),false);
    assert.equal(publicV4("8.8.8.8"),true);
    const url="https://hermes.example/p/film/webhooks/canvas";assert.equal(readHermesRoute({...base,CANVAS_HERMES_WEBHOOK_URL:url})!.endpoint.href,url);
    for(const secret of ["","whsec_fake","INSECURE_NO_AUTH"])assert.throws(()=>readHermesRoute({...base,CANVAS_HERMES_WEBHOOK_URL:url,CANVAS_HERMES_WEBHOOK_SECRET:secret}),/invalid_signing_key/);
    assert.equal(readHermesRoute({...base,CANVAS_HERMES_WEBHOOK_URL:url,CANVAS_HERMES_WEBHOOK_ENABLED:"false"}),undefined);
    const plain=readHermesRoute({...base,CANVAS_HERMES_WEBHOOK_URL:url})!;
    const body=Buffer.from('{"x":1}');
    assert.equal(hermesHeaders(plain.key,"id","1",body)["webhook-signature"],"v1,"+createHmac("sha256",raw).update('id.1.{"x":1}').digest("base64"));
});
