import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash} from "node:crypto";
import {BackendClient} from "../runtime/backend-client.js";
import {episodeHandoff,folderHandoff} from "./jianying-handoff.js";
import {runCanvasCli} from "../canvas-cli.js";

test("handoff CLI shares established authenticated API, streams full/incremental ZIP and never overwrites",async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"jianying-handoff-cli-"));
    const full=path.join(root,"full.zip"),delta=path.join(root,"delta.zip"),baselineFile=path.join(root,"manifest.json");
    const baseline={deliveryId:"delivery-1",episodeId:"ep",clips:[]};
    fs.writeFileSync(baselineFile,JSON.stringify(baseline));
    const zip=Buffer.alloc(22);zip.writeUInt32LE(0x06054b50,0);
    const hash="b".repeat(64),latestProtocolHash="preflight-1";
    let previewRevision=hash,mode:"ok"|"broken"|"json"|"race"="ok",racePath=full;
    const requests:Array<{url:string;method:string;body:any}>=[];
    const server=createServer(async(req,res)=>{
        assert.equal(req.headers.authorization,"Bearer test-key");
        const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);
        const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
        requests.push({url:req.url!,method:req.method!,body});
        if(req.url?.endsWith("/delivery-preview")){
            res.setHeader("content-type","application/json");
            res.end(JSON.stringify({ok:true,revision:previewRevision,preflightRevision:latestProtocolHash,summary:{added:1}}));return;
        }
        if(req.url?.endsWith("/deliveries")){
            res.setHeader("content-type","application/json");
            res.end(JSON.stringify({ok:true,deliveries:[baseline]}));return;
        }
        assert.ok(req.url?.endsWith("/export")||req.url?.endsWith("/delivery-incremental"),"no other calls or generation");
        assert.equal(body.deliveryRevision,hash);
        if(mode==="json"){res.setHeader("content-type","application/json");res.end("{}");return;}
        res.writeHead(200,{"content-type":"application/zip","x-delivery-id":"id-verified"});
        if(mode==="broken"){res.end(zip.subarray(0,20));return;}
        if(mode==="race")fs.writeFileSync(racePath,"do not overwrite");
        res.end(zip);
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const originalUrl=process.env.INFINITE_CANVAS_BACKEND_URL,originalToken=process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    const url="http://127.0.0.1:"+(server.address() as any).port;
    process.env.INFINITE_CANVAS_BACKEND_URL=url;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN="test-key";
    t.after(()=>{
        server.closeAllConnections();server.close();fs.rmSync(root,{recursive:true,force:true});
        if(originalUrl===undefined)delete process.env.INFINITE_CANVAS_BACKEND_URL;else process.env.INFINITE_CANVAS_BACKEND_URL=originalUrl;
        if(originalToken===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=originalToken;
    });
    const command=(...args:string[])=>runCanvasCli(["episode","handoff","--episode","ep",...args]);
    const cliBefore=requests.length;
    await assert.rejects(command("--history","--preview"),/exactly one/);
    await assert.rejects(command("--out",delta),/compare/);
    await assert.rejects(command("--zip",full),/requires --revision/);
    await assert.rejects(command("--compare",baselineFile,"--baseline","a","--preview"),/only one/);
    assert.equal(requests.length,cliBefore,"invalid commands do not query the server");
    await command("--history");
    assert.equal(requests.at(-1)?.method,"GET");
    await command("--preview","--include-storyboard");
    assert.deepEqual(requests.at(-1)?.body,{captions:true,allowIncomplete:false,allowStale:false,mode:"zip",includeStoryboard:true});
    const downloaded=await command("--zip",full,"--revision",hash,"--allow-stale","--no-captions") as any;
    assert.equal(downloaded.bytes,zip.length);
    assert.equal(downloaded.sha256,createHash("sha256").update(zip).digest("hex"));
    assert.equal(downloaded.deliveryId,"id-verified");
    assert.deepEqual(fs.readFileSync(full),zip);
    assert.deepEqual(requests.at(-1)?.body,{captions:false,allowIncomplete:false,allowStale:true,revision:latestProtocolHash,deliveryRevision:hash});
    let count=requests.length;
    await assert.rejects(command("--zip",full,"--revision",hash),/already exists/);
    assert.equal(requests.length,count,"existing file fails before backend calls");
    await command("--compare",baselineFile,"--preview");
    assert.deepEqual(requests.at(-1)?.body.baseline,baseline);
    assert.equal(requests.at(-1)?.body.mode,"incremental");
    await command("--baseline","delivery-1","--out",delta,"--revision",hash,"--allow-incomplete");
    assert.deepEqual(fs.readFileSync(delta),zip);
    assert.equal(requests.at(-1)?.url?.split("/").at(-1),"delivery-incremental");
    assert.deepEqual(requests.at(-1)?.body,{captions:true,allowIncomplete:true,allowStale:false,baselineId:"delivery-1",deliveryRevision:hash});
    const dir=path.join(root,"revision-02");
    const directoryDelivery=await command("--baseline","delivery-1","--out",dir,"--revision",hash) as any;
    assert.equal(directoryDelivery.file,path.join(dir,"delivery.zip"));
    assert.deepEqual(fs.readFileSync(directoryDelivery.file),zip);
    const badDir=path.join(root,"revision-bad");
    mode="broken";
    await assert.rejects(command("--baseline","delivery-1","--out",badDir,"--revision",hash),/Incomplete ZIP/);
    assert.equal(fs.existsSync(badDir),false,"only a directory created by this failed delivery is removed");
    mode="ok";
    const bad=path.join(root,"bad.zip"),api=new BackendClient(url,"test-key");
    count=requests.length;previewRevision="c".repeat(64);
    await assert.rejects(episodeHandoff(api,{episodeId:"ep",zipFile:bad,revision:hash}),/plan changed/);
    assert.equal(requests.length,count+1,"stale preview cannot stream a new archive");
    assert.equal(fs.existsSync(bad),false);
    previewRevision=hash;mode="broken";
    await assert.rejects(episodeHandoff(api,{episodeId:"ep",zipFile:bad,revision:hash}),/Incomplete ZIP/);
    assert.equal(fs.existsSync(bad),false);
    mode="json";
    await assert.rejects(episodeHandoff(api,{episodeId:"ep",zipFile:bad,revision:hash}),/Expected a ZIP/);
    assert.equal(fs.existsSync(bad),false);
    mode="race";racePath=bad;
    await assert.rejects(episodeHandoff(api,{episodeId:"ep",zipFile:bad,revision:hash}),/EEXIST/);
    assert.equal(fs.readFileSync(bad,"utf8"),"do not overwrite");
    assert.equal(fs.readdirSync(root).some(file=>file.startsWith(".canvas-handoff-")),false,"temporary output always removed");
});


test("folder handoff uses explicit reviewed revision and shares atomic ZIP publication",async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"folder-handoff-cli-")),file=path.join(root,"delivery.zip");
    const requests:any[]=[];const revision="c".repeat(64),zip=Buffer.alloc(22);zip.writeUInt32LE(0x06054b50,0);
    const server=createServer(async(req,res)=>{
        assert.equal(req.headers.authorization,"Bearer test-key");
        const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);
        const body=JSON.parse(Buffer.concat(chunks).toString());requests.push({url:req.url,body});
        if(req.url==="/folder-projects/session/delivery-preview"){res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true,preview:{revision}}));return;}
        assert.equal(req.url,"/folder-projects/session/delivery-export");assert.deepEqual(body,{episodeId:"ep",revision,allowHistorical:true});
        res.setHeader("content-type","application/zip");res.end(zip);
    });server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(root,{recursive:true,force:true});});
    const api=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test-key");
    await assert.rejects(folderHandoff(api,"session",{episodeId:"ep",zipFile:file}),/requires --revision/);
    await folderHandoff(api,"session",{episodeId:"ep",preview:true});
    await folderHandoff(api,"session",{episodeId:"ep",zipFile:file,revision,allowHistorical:true});
    assert.deepEqual(fs.readFileSync(file),zip);
    await assert.rejects(folderHandoff(api,"session",{episodeId:"ep",zipFile:file,revision}),/already exists/);
    assert.equal(requests.length,2);
});
