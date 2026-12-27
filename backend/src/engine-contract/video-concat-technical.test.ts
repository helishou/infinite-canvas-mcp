import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { mediaToolPath } from "./media-tools.js";
import { VideoConcatBackend } from "./video-concat.js";
import { finalTechnicalProof } from "../drama/final-compose-guards.js";

test("ordinary assembly measures the output and retains mute source evidence without implying dialogue",{timeout:30000},async t=>{
    const dir=mkdtempSync(join(tmpdir(),"concat-measure-"));
    const db=new BackendDatabase(":memory:");
    t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
    const stores=createStores(db), engine=new VideoConcatBackend(stores.tasks,mediaToolPath("ffmpeg"),undefined,stores.media);
    const keys=[];
    for(const [i,duration] of [1.2,2.3].entries()){
        const file=join(dir,`${i}.mp4`);
        const generated=spawnSync(mediaToolPath("ffmpeg"),["-hide_banner","-loglevel","error","-y","-f","lavfi","-i",`color=c=${i?"blue":"red"}:s=64x48:r=30`,
            ...(i?["-f","lavfi","-i","anullsrc=r=48000:cl=stereo"]:[]),"-t",String(duration),"-c:v","libx264","-threads","1",...(i?["-c:a","aac"]:[]),file]);
        assert.equal(generated.status,0,String(generated.stderr));
        keys.push(stores.media.store(readFileSync(file),{name:`${i}.mp4`,mimeType:"video/mp4",width:64,height:48,durationMs:duration*1000}).storageKey);
    }
    const started=await engine.run(keys,"","auto","measured-ordinary",undefined,"sequence",[1.2,2.3]);
    const deadline=Date.now()+15000;
    while(["queued","running"].includes(stores.tasks.get(started.id)!.status)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
    const task=stores.tasks.get(started.id)!;
    assert.equal(task.status,"succeeded",task.error||"");
    const key=String((task.result!.media as {storageKey:string}).storageKey), media=db.getMediaFile(key)!;
    const proof=finalTechnicalProof(task,media)!;
    assert.ok(Math.abs(proof.durationMs-3500)<36);
    assert.equal(proof.hasAudio,true);
    assert.equal(proof.width,64);assert.equal(proof.height,48);
    assert.deepEqual((proof.sourceMedia as any[]).map(p=>p.hasAudio),[false,true]);
    assert.throws(()=>finalTechnicalProof(task,{...media,durationMs:1000}),/记录与归档不一致/);
    const reused=await engine.run(keys,"","auto","measured-ordinary",undefined,"sequence",[1.2,2.3]);
    assert.equal(reused.status,"succeeded");assert.equal(stores.tasks.list({kind:"video-concat"}).length,1);
    await assert.rejects(engine.run(keys,"","auto","measured-ordinary",undefined,"sequence",[2,2]),/不同输入/);
});
