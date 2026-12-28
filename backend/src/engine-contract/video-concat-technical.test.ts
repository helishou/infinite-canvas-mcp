import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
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

test("sequence assembly preserves source video/audio start offsets on a common clock", {timeout:30000}, async t => {
    const dir = mkdtempSync(join(tmpdir(), "concat-delayed-clock-"));
    const db = new BackendDatabase(":memory:");
    t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });
    const stores = createStores(db), engine = new VideoConcatBackend(stores.tasks, mediaToolPath("ffmpeg"), undefined, stores.media);
    const ff = (args: string[]) => {
        const result = spawnSync(mediaToolPath("ffmpeg"), ["-hide_banner","-loglevel","error","-y",...args]);
        assert.equal(result.status,0,String(result.stderr));
    };
    const delayedAudio = join(dir,"audio.mp4");
    const delayedVideo = join(dir,"video.mp4");
    ff(["-f","lavfi","-i","color=c=red:s=64x48:r=30:d=2",
        "-itsoffset","0.6","-f","lavfi","-i","sine=frequency=1000:sample_rate=48000:duration=1",
        "-map","0:v","-map","1:a","-c:v","libx264","-threads","1","-c:a","aac",delayedAudio]);
    // Visual transition is at 0.5s into this late-starting video track, i.e. 0.9s into the original MP4.
    ff(["-itsoffset","0.4","-f","lavfi","-i","color=c=blue:s=64x48:r=30:d=1.6,drawbox=color=lime:t=fill:enable='gte(t,0.5)'",
        "-f","lavfi","-i","anullsrc=r=48000:cl=stereo:d=2","-map","0:v","-map","1:a","-c:v","libx264","-threads","1","-c:a","aac",delayedVideo]);
    const keys = [delayedAudio,delayedVideo].map(file=>stores.media.store(readFileSync(file),
        {name:file,mimeType:"video/mp4",width:64,height:48,durationMs:2000}).storageKey);
    const taskId = (await engine.run(keys,"","auto","delayed-clock",undefined,"sequence",[2,2])).id;
    const deadline = Date.now()+15000;
    while (["queued","running"].includes(stores.tasks.get(taskId)!.status) && Date.now()<deadline) await new Promise(r=>setTimeout(r,20));
    const task = stores.tasks.get(taskId)!;
    assert.equal(task.status,"succeeded",task.error||"");
    const media = db.getMediaFile(String((task.result!.media as {storageKey:string}).storageKey))!;
    const proof = finalTechnicalProof(task,media)!;
    assert.equal(proof.timelinePolicy,"preserve-container-clock");
    assert.ok(Math.abs(proof.durationMs-4000)<36);
    const source = proof.sourceMedia as {containerStartMs:number; videoStartMs:number;audioStartMs:number}[];
    assert.ok(source[0].audioStartMs-source[0].containerStartMs>500);
    assert.ok(source[1].videoStartMs-source[1].containerStartMs>350);
    const pcm = join(dir,"out.pcm");
    ff(["-i",media.filePath,"-vn","-ac","1","-ar","48000","-f","s16le",pcm]);
    const signal = readFileSync(pcm);
    const peak = (from:number,to:number) => {
        let max=0;
        for(let sample=Math.round(from*48000);sample<Math.round(to*48000);sample++) max=Math.max(max,Math.abs(signal.readInt16LE(sample*2)));
        return max;
    };
    assert.ok(peak(0.1,0.5)<100,"opening silence must not be replaced by advanced audio");
    assert.ok(peak(0.7,1.3)>1000,"delayed audio must remain audible in original time window");
    assert.ok(peak(1.7,3.9)<100,"trailing silence and second segment remain silent");
    const rgbAt = (time:number) => {
        const file = join(dir,"pixel.rgb");
        ff(["-ss",String(time),"-i",media.filePath,"-frames:v","1","-vf","scale=2:2","-pix_fmt","rgb24","-f","rawvideo",file]);
        return readFileSync(file);
    };
    const before=rgbAt(2.65), after=rgbAt(3.05);
    assert.ok(before[2]>150 && before[1]<100,"late video transition must not be advanced");
    assert.ok(after[1]>150 && after[2]<100,"transition must remain at its source-clock position");
});

test("assembly refuses same-size changed archives before ffmpeg, for ordinary and frozen delivery", {timeout:30000}, async t => {
    const dir=mkdtempSync(join(tmpdir(),"concat-digest-"));
    const db=new BackendDatabase(":memory:");
    t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
    const stores=createStores(db), engine=new VideoConcatBackend(stores.tasks,mediaToolPath("ffmpeg"),undefined,stores.media);
    const file=join(dir,"original.mp4");
    const generated=spawnSync(mediaToolPath("ffmpeg"),["-v","error","-y","-f","lavfi","-i","color=c=red:s=64x48:r=30:d=1",
        "-c:v","libx264","-threads","1",file]);
    assert.equal(generated.status,0,String(generated.stderr));
    const bytes=readFileSync(file);
    const media=stores.media.store(bytes,{name:"source.mp4",mimeType:"video/mp4",width:64,height:48,durationMs:1000});
    const changed=Buffer.from(bytes);changed[changed.length-1]^=1;
    writeFileSync(media.filePath,changed);
    for(const frozen of [false,true]){
        const id=frozen?"digest-frozen":"digest-ordinary";
        await engine.run([media.storageKey],"","auto",id,undefined,"sequence",[1],frozen?{nativeFrames:[{width:64,height:48}]}:undefined);
        const deadline=Date.now()+10000;
        while(["queued","running"].includes(stores.tasks.get(id)!.status)&&Date.now()<deadline) await new Promise(r=>setTimeout(r,20));
        const result=stores.tasks.get(id)!;
        assert.equal(result.status,"failed");
        assert.match(result.error||"",/归档内容已变化/);
        assert.equal(result.result?.media,undefined);
    }
    writeFileSync(media.filePath,bytes);
    await engine.run([media.storageKey],"","auto","digest-restored",undefined,"sequence",[1]);
    const deadline=Date.now()+10000;
    while(["queued","running"].includes(stores.tasks.get("digest-restored")!.status)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
    assert.equal(stores.tasks.get("digest-restored")!.status,"succeeded",stores.tasks.get("digest-restored")!.error||"");
});

test("ordinary measured concat recovers the exact archived output after process loss, without re-encoding", {timeout:30000}, async t => {
    const dir=mkdtempSync(join(tmpdir(),"ordinary-concat-restart-"));
    const dbPath=join(dir,"runtime.sqlite");
    let db=new BackendDatabase(dbPath);
    t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
    let stores=createStores(db);
    const source=join(dir,"clip.mp4");
    const generated=spawnSync(mediaToolPath("ffmpeg"),["-v","error","-y","-f","lavfi","-i","color=c=blue:s=64x48:r=30:d=1","-c:v","libx264","-threads","1",source]);
    assert.equal(generated.status,0,String(generated.stderr));
    const media=stores.media.store(readFileSync(source),{name:"clip.mp4",mimeType:"video/mp4",width:64,height:48,durationMs:1000});
    const taskId="ordinary-crash-window";
    let engine=new VideoConcatBackend(stores.tasks,mediaToolPath("ffmpeg"),undefined,stores.media);
    await engine.run([media.storageKey],"","auto",taskId,undefined,"sequence",[1]);
    const awaitTerminal=async()=>{const deadline=Date.now()+12000;while(["queued","running"].includes(stores.tasks.get(taskId)!.status)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));return stores.tasks.get(taskId)!;};
    const finished=await awaitTerminal();assert.equal(finished.status,"succeeded",finished.error||"");
    const key=(finished.result!.media as {storageKey:string}).storageKey;
    assert.match(key,/^video:verified-final-/);
    const prior=db.getMediaFile(key)!;
    // Recreate the persisted crash window: media and proof committed, no terminal task receipt.
    db.updateTask(taskId,{status:"running",result:null});
    db.close(); db=new BackendDatabase(dbPath);stores=createStores(db);
    // Source is no longer accessible, and FFmpeg executable is intentionally absent.
    // A new encoding would fail; only the exact durable archive can finish the job.
    rmSync(media.filePath);
    engine=new VideoConcatBackend(stores.tasks,join(dir,"missing-ffmpeg"),undefined,stores.media);
    assert.equal(await engine.recoverArchived(taskId),true);
    const recovered=await awaitTerminal();assert.equal(recovered.status,"succeeded",recovered.error||"");
    assert.equal((recovered.result!.media as {storageKey:string}).storageKey,key);
    assert.deepEqual(db.getMediaFile(key),prior);
    assert.deepEqual(finalTechnicalProof(recovered,prior),finalTechnicalProof(finished,prior));
    assert.equal(stores.tasks.list({kind:"video-concat"}).length,1);
});


test("archive-only startup recovery does not rerun unarchived or cancelled concat", async t => {
    const db=new BackendDatabase(":memory:");t.after(()=>db.close());
    const stores=createStores(db), engine=new VideoConcatBackend(stores.tasks,"missing-ffmpeg",undefined,stores.media);
    db.createTask("incomplete-concat","video-concat",{videos:["video:x"],durations:[1]},{layout:"sequence",verifiedArchive:{sha256:"a".repeat(64)}});
    assert.equal(await engine.recoverArchived("incomplete-concat"),false);
    assert.equal(db.getTask("incomplete-concat")?.status,"queued");
    db.updateTask("incomplete-concat",{status:"cancelled"});
    assert.equal(await engine.recoverArchived("incomplete-concat"),false);
    assert.equal(db.getTask("incomplete-concat")?.status,"cancelled");
});

test("64 source clips with mixed audio assemble through the file-backed timeline", {timeout:120000}, async t => {
    const dir=mkdtempSync(join(tmpdir(),"concat-long64-"));
    const db=new BackendDatabase(":memory:");
    t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
    const stores=createStores(db),engine=new VideoConcatBackend(stores.tasks,mediaToolPath("ffmpeg"),undefined,stores.media);
    const keys=[];
    for (let i=0;i<2;i++) {
        const file=join(dir,`source-${i}.mp4`);
        const args=["-v","error","-y","-f","lavfi","-i",`color=c=${i?"blue":"red"}:s=64x48:r=30`,
            ...(i?["-f","lavfi","-i","sine=frequency=1000:sample_rate=48000"]:[]),"-t","0.2","-c:v","libx264","-threads","1",...(i?["-c:a","aac"]:[]),file];
        const generated=spawnSync(mediaToolPath("ffmpeg"),args);
        assert.equal(generated.status,0,String(generated.stderr));
        keys.push(stores.media.store(readFileSync(file),{name:`source-${i}.mp4`,mimeType:"video/mp4",width:64,height:48,durationMs:200}).storageKey);
    }
    const order=Array.from({length:64},(_,i)=>keys[i%4===0?0:1]);
    const started=await engine.run(order,"","auto","long64",undefined,"sequence",order.map(()=>0.2));
    const deadline=Date.now()+100000;
    while(["queued","running"].includes(stores.tasks.get(started.id)!.status)&&Date.now()<deadline) await new Promise(r=>setTimeout(r,50));
    const task=stores.tasks.get(started.id)!;
    assert.equal(task.status,"succeeded",task.error||"");
    const media=db.getMediaFile(String((task.result!.media as {storageKey:string}).storageKey))!;
    const proof=finalTechnicalProof(task,media)!;
    assert.ok(Math.abs(proof.durationMs-12800)<36);
    assert.deepEqual((proof.sourceMedia as any[]).map(p=>p.hasAudio),order.map(key=>key===keys[1]));
    assert.equal(proof.hasAudio,true);
    assert.equal((await engine.run(order,"","auto","long64",undefined,"sequence",order.map(()=>0.2))).status,"succeeded");
});
