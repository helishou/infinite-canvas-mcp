import assert from "node:assert/strict";
import {test} from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {unzipSync} from "fflate";
import {JianyingZipWriter,buildJianyingDraft,type JianyingCaption,type JianyingExportPlan} from "./jianying-export.js";
import {
    prepareJianyingDelivery,writeJianyingIncrementalDelivery,parseJianyingDeliveryManifest,
    recordJianyingDelivery,getJianyingDelivery,listJianyingDeliveries,type JianyingDeliveryComparison,
} from "./jianying-delivery.js";
import type {BackendDatabase} from "../db.js";

const sha=(data:string|Buffer)=>createHash("sha256").update(data).digest("hex");
type Item = { id:string; data:string; durationMs?:number; shotIds?:string[]; key?:string; stale?:boolean; filename?:string; noHash?:boolean };
function fixture(t: {after(fn:()=>void):void}) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jianying-delivery-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    let serial=0;
    const exportPlan=(items:Item[],captions:JianyingCaption[]=[],captionEnabled=true,allIds=items.map(i=>i.id))=>{
        const media=items.map((item,i)=>{
            const filename=item.filename??`${i+1}-${item.id}.mp4`,filePath=path.join(dir,`${serial++}.mp4`);
            fs.writeFileSync(filePath,item.data);
            return {path:"jianying/fixture/materials/"+filename,filePath,bytes:Buffer.byteLength(item.data),fileName:filename,
                sha256:item.noHash?"":sha(item.data),storageKey:item.key??("video:"+item.id),targetId:item.id,
                shotIds:item.shotIds??["shot-"+item.id],durationMs:item.durationMs??3000,durationEstimated:false,stale:!!item.stale};
        });
        const draft=buildJianyingDraft({name:"fixture",width:864,height:480,fps:24,
            clips:media.map(m=>({fileName:m.fileName,durationUs:m.durationMs*1000})),captions:captionEnabled?captions:[]});
        const preview={draftRoot:"",revision:"a".repeat(64),totalSegments:allIds.length,availableSegments:media.length,
            missingSegments:allIds.length-media.length,staleSegments:media.filter(m=>m.stale).length,durationMs:draft.durationUs/1000,
            mediaBytes:media.reduce((n,m)=>n+m.bytes,0),captionCount:captions.length,
            segments:allIds.map((id,index)=>({index,title:id,included:items.some(m=>m.id===id),stale:false,durationEstimated:false,durationMs:items.find(m=>m.id===id)?.durationMs??3000})),
            warnings:[]};
        const plan:JianyingExportPlan&{captions:JianyingCaption[]}={name:"fixture",draft,preview,subtitleFiles:draft.srt?{"subtitles/main.srt":draft.srt}:{},
            media,captionCount:captionEnabled?captions.length:0,calibrationApplied:false,warnings:[],fileName:"fixture.zip",captions:captionEnabled?captions:[]};
        return plan;
    };
    const sqlite=new DatabaseSync(":memory:");
    t.after(()=>sqlite.close());
    sqlite.exec(`CREATE TABLE drama_operation_receipts(operation_id TEXT PRIMARY KEY,scope TEXT NOT NULL,request_hash TEXT NOT NULL,receipt_json TEXT NOT NULL,created_at TEXT NOT NULL)`);
    const db={db:sqlite,getOperationReceiptHash(id:string,scope:string){return sqlite.prepare("SELECT request_hash FROM drama_operation_receipts WHERE operation_id=? AND scope=?").get(id,scope)?.request_hash??null;},
        getOperationReceipt(id:string,scope:string,hash:string){const r=sqlite.prepare("SELECT receipt_json FROM drama_operation_receipts WHERE operation_id=? AND scope=? AND request_hash=?").get(id,scope,hash);return r?JSON.parse(String(r.receipt_json)):null;},
        putOperationReceipt(id:string,scope:string,hash:string,row:unknown){sqlite.prepare("INSERT INTO drama_operation_receipts VALUES (?,?,?,?,?)").run(id,scope,hash,JSON.stringify(row),new Date().toISOString());}} as unknown as BackendDatabase;
    return {exportPlan,db};
}
const scope={episodeId:"episode-stable",productionRevision:7};
const a={id:"A",data:"aaa"},b={id:"B",data:"bbb"},c={id:"C",data:"ccc"};
const caption=(text:string,startUs=0):JianyingCaption=>({text,startUs,durationUs:1000000});
async function zip(d:JianyingDeliveryComparison){
    const chunks:Uint8Array[]=[];
    const writer=new JianyingZipWriter(chunk=>{chunks.push(chunk);});
    await writeJianyingIncrementalDelivery(d,writer);
    return unzipSync(Buffer.concat(chunks.map(b=>Buffer.from(b))));
}

test("single same-duration adopted replacement emits exactly one new video; identical bytes with new storage key do not resend",async t=>{
    const f=fixture(t),baseline=prepareJianyingDelivery(f.exportPlan([a,b,c]),scope).manifest;
    const d=prepareJianyingDelivery(f.exportPlan([{...a,key:"video:A-new",filename:"renamed-A.mp4"},{...b,data:"changed"},c]),{...scope,baseline});
    assert.equal(d.summary.replacedClips,1);
    assert.equal(d.summary.unchangedClips,2);
    assert.equal(d.summary.newVideoFiles,1);
    assert.equal(d.changes.find(c=>c.targetId==="B")?.kind,"video_replaced");
    assert.ok(d.changes.find(c=>c.targetId==="B")?.warnings.some(w=>w.includes("即使时长相同")));
    assert.equal(d.changes.find(c=>c.targetId==="A")?.current?.material.deliveryId,baseline.deliveryId);
    const files=await zip(d),keys=Object.keys(files);
    assert.deepEqual(keys.filter(k=>k.startsWith("materials/")),["materials/2-B.mp4"]);
    assert.equal(Buffer.from(files["materials/2-B.mp4"]).toString(),"changed");
    assert.ok(keys.includes("替换清单.csv")&&keys.includes("changes.json")&&keys.includes("使用说明.md"));
    assert.deepEqual(parseJianyingDeliveryManifest(JSON.parse(Buffer.from(files["manifest.json"]).toString()),scope.episodeId),d.manifest);
});

test("caption-only differences and disable generate no video; new SRT and subtitle diff derived from same exact cues",async t=>{
    const f=fixture(t);
    const old=prepareJianyingDelivery(f.exportPlan([a,b],[caption("旧对白")]),{...scope,captions:true}).manifest;
    const plan=f.exportPlan([a,b],[caption("新对白")]);
    const d=prepareJianyingDelivery(plan,{...scope,baseline:old,captions:true});
    assert.equal(d.summary.subtitleOnlyClips,1);assert.equal(d.summary.newVideoFiles,0);
    const files=await zip(d);
    assert.equal(Buffer.from(files["subtitles/main.srt"]).toString(),plan.draft.srt);
    assert.match(Buffer.from(files["subtitles/台词变化.csv"]).toString(),/旧对白/);
    assert.match(Buffer.from(files["subtitles/台词变化.csv"]).toString(),/新对白/);
    const disabled=prepareJianyingDelivery(f.exportPlan([a,b],[],false),{...scope,baseline:d.manifest,captions:false});
    assert.equal(disabled.summary.newVideoFiles,0);assert.ok(disabled.subtitleChanged);
    assert.ok(disabled.warnings.some(w=>w.includes("关闭字幕")));
    const z=await zip(disabled);assert.ok(!("subtitles/main.srt" in z));assert.ok("subtitles/台词变化.csv" in z);
});

test("same bytes, changed prompt / stale flag cannot silently restart or resend; new IDs with same content reuse original bytes",async t=>{
    const f=fixture(t),baseline=prepareJianyingDelivery(f.exportPlan([a,b]),scope).manifest;
    const d=prepareJianyingDelivery(f.exportPlan([{...a,stale:true},b,{id:"D",data:"aaa",shotIds:["shot-A","shot-new"]}]),{...scope,baseline});
    assert.equal(d.summary.newVideoFiles,0);
    assert.equal(d.summary.newClips,1);
    assert.equal(d.changes.find(c=>c.targetId==="A")?.inputOutdated,true);
    assert.deepEqual(d.changes.find(c=>c.targetId==="D")?.mappedTargetIds,["A"]);
    assert.equal(d.changes.find(c=>c.targetId==="D")?.current?.material.filename,baseline.clips[0].material.filename);
    const files=await zip(d);assert.equal(Object.keys(files).filter(k=>k.startsWith("materials/")).length,0);
    const again=prepareJianyingDelivery(f.exportPlan([{...a,stale:true},b,{id:"D",data:"aaa",shotIds:["shot-A","shot-new"]}]),{...scope,baseline:d.manifest});
    assert.equal(again.manifest.clips[2].material.deliveryId,baseline.deliveryId,"chain retains actual original package");
});

test("reordering, duration change, and shifted captions are explicit; missing current media not deletion",t=>{
    const f=fixture(t);
    const old=prepareJianyingDelivery(f.exportPlan([a,b,c],[caption("B",3000000)]),{...scope,captions:true}).manifest;
    const plan=f.exportPlan([b,{...a,durationMs:3200}],[caption("B",0)],true,["B","A","C"]);
    const d=prepareJianyingDelivery(plan,{...scope,baseline:old,captions:true,sourceTargetIds:["B","A","C"]});
    assert.equal(d.summary.newVideoFiles,0);assert.equal(d.summary.reorderedClips,2);
    assert.equal(d.changes.find(c=>c.targetId==="B")?.timelineShiftMs,-3000);
    assert.equal(d.changes.find(c=>c.targetId==="A")?.durationDeltaMs,200);
    assert.equal(d.changes.find(c=>c.targetId==="C")?.kind,"unavailable");
    const removed=prepareJianyingDelivery(f.exportPlan([a,b]),{...scope,baseline:old,sourceTargetIds:["A","B"]});
    assert.equal(removed.changes.find(c=>c.targetId==="C")?.kind,"removed");
    const partial=prepareJianyingDelivery(plan,{...scope,baseline:old});
    assert.equal(partial.changes.find(c=>c.targetId==="C")?.kind,"unavailable");
});

test("incremental package contains unique new media hashes even across multiple added clips",async t=>{
    const f=fixture(t),baseline=prepareJianyingDelivery(f.exportPlan([a]),scope).manifest;
    const d=prepareJianyingDelivery(f.exportPlan([a,b,{id:"C",data:b.data}]),{...scope,baseline});
    assert.equal(d.summary.newClips,2);assert.equal(d.summary.newVideoFiles,1);
    assert.deepEqual(d.manifest.clips[1].material,d.manifest.clips[2].material);
    const files=await zip(d);assert.deepEqual(Object.keys(files).filter(p=>p.startsWith("materials/")),["materials/2-B.mp4"]);
});

test("stable revision binds actual bytes and previous manifest, and rejects changed same-sized archive",async t=>{
    const f=fixture(t),original=f.exportPlan([a]);
    const baseline=prepareJianyingDelivery(original,scope).manifest;
    const current=f.exportPlan([{...a,noHash:true,data:"xyz"}]);
    const d=prepareJianyingDelivery(current,{...scope,baseline});
    assert.equal(d.manifest.clips[0].archivedSha256,null);
    assert.equal(d.plan.media[0].sha256,sha("xyz"));
    const again=prepareJianyingDelivery(current,{...scope,baseline});
    assert.equal(d.revision,again.revision,"random delivery ID not part of optimistic revision");
    fs.writeFileSync(current.media[0].filePath,"qrs");
    assert.throws(()=>prepareJianyingDelivery(current,{...scope,baseline,expectedRevision:d.revision}),/内容已变化/);
    await assert.rejects(zip(d),/归档内容发生变化/);
    fs.writeFileSync(original.media[0].filePath,"zzz");
    assert.throws(()=>prepareJianyingDelivery(original,scope),/媒体归档内容发生变化/);
});

test("mutated unchanged media after preflight blocks incremental export even when no new video is copied",async t=>{
    const f=fixture(t);
    const plan=f.exportPlan([a,b]);
    const old=prepareJianyingDelivery(plan,scope).manifest;
    const d=prepareJianyingDelivery(plan,{...scope,baseline:old});
    assert.equal(d.media.length,0);
    fs.writeFileSync(plan.media[1].filePath,"bad");
    await assert.rejects(zip(d),/归档内容发生变化/);
});

test("aborted ZIP releases backpressure and cannot finish a completed manifest",async t=>{
    const f=fixture(t),plan=f.exportPlan([a]);
    const old=prepareJianyingDelivery(plan,scope).manifest;
    const d=prepareJianyingDelivery(f.exportPlan([{...a,data:"new-bytes"}]),{...scope,baseline:old});
    const writer=new JianyingZipWriter(()=>false);
    const pending=writeJianyingIncrementalDelivery(d,writer);
    // Simulates a disconnected client while the socket has no capacity.
    writer.terminate();
    await assert.rejects(pending,/终止/);
    assert.deepEqual(listJianyingDeliveries(f.db,scope.episodeId),[]);
});

test("only completed delivery history survives readback, is stable scoped and validates external manuscript",t=>{
    const f=fixture(t),d=prepareJianyingDelivery(f.exportPlan([a,b]),scope);
    assert.deepEqual(listJianyingDeliveries(f.db,scope.episodeId),[]);
    recordJianyingDelivery(f.db,d.manifest);
    recordJianyingDelivery(f.db,d.manifest);
    assert.equal(listJianyingDeliveries(f.db,scope.episodeId).length,1);
    assert.deepEqual(getJianyingDelivery(f.db,scope.episodeId,d.manifest.deliveryId),d.manifest);
    assert.equal(getJianyingDelivery(f.db,"another-episode",d.manifest.deliveryId),null);
    assert.throws(()=>parseJianyingDeliveryManifest(d.manifest,"another-episode"),/其他分集/);
    assert.throws(()=>parseJianyingDeliveryManifest({...d.manifest,clips:[{...d.manifest.clips[0],durationMs:1234}]},scope.episodeId),/不一致|摘要不匹配/);
    assert.throws(()=>parseJianyingDeliveryManifest({contract:"jianying-export-v1",media:[]},scope.episodeId),/不支持/);
    assert.deepEqual(parseJianyingDeliveryManifest({delivery:d.manifest},scope.episodeId),d.manifest);
    const local=prepareJianyingDelivery(f.exportPlan([a]),{...scope,mode:"local_import"});
    recordJianyingDelivery(f.db,local.manifest,"local_import",{draftId:"editor-uuid",name:"fixture-交付01",deliveryVersion:1});
    assert.equal(listJianyingDeliveries(f.db,scope.episodeId)[0].details.deliveryVersion,1);
    assert.throws(()=>recordJianyingDelivery(f.db,local.manifest,"zip"),/交付方式/);
});
