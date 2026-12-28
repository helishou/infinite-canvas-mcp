import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { DramaPipeline } from "./pipeline.js";

test("scheduler consumes a persisted opt-in render intent once; pause and historical render do not admit ASR", async () => {
    const originalAuto=process.env.WHISPER_AUTO_AUDIT,originalDevice=process.env.WHISPER_DEVICE;
    const db=new BackendDatabase(":memory:"), store=new PipelineStore(db.db);
    const pipeline=new DramaPipeline({store,token:"test"});
    const p=pipeline as unknown as {
        startPendingAutomaticDialogueAudits(drama:string):void;
        notifyEpisodeJob(job:JobRow):void;
        request(method:string,url:string,body:unknown):Promise<unknown>;
        background:Set<Promise<void>>;
    };
    let submissions: unknown[]=[];
    const drain=async()=>{while(p.background.size)await Promise.all([...p.background]);};
    p.request=async(method,url,body)=>{
        assert.equal(method,"POST");
        assert.equal(url,"/drama/episodes/new/final-dialogue-audit");
        submissions.push(body);
        return {state:"pending",taskId:"asr",message:"本地转录"};
    };
    function render(id:string,episodeId:string,optIn:boolean) {
        const revision=store.get("d")!.revision;
        store.enqueue({id,dramaId:"d",episodeId,kind:"render",stage:"render",dedupeKey:id,payload:optIn?{autoDialogueAuditRevision:revision}:{}});
        store.claimById(id);
        store.markRunning(id,"concat-"+id);
        store.succeed(id,{taskId:"concat-"+id,storageKey:"video:"+id});
        return store.job(id)!;
    }
    try {
        store.upsert({dramaId:"d",status:"running"});
        delete process.env.WHISPER_AUTO_AUDIT; delete process.env.WHISPER_DEVICE;
        const row=render("r","new",true);
        p.notifyEpisodeJob(row);
        await drain();
        assert.equal(submissions.length,0,"both flags are disabled by default");
        process.env.WHISPER_AUTO_AUDIT="1";process.env.WHISPER_DEVICE="cpu";
        render("historical","old",false);
        p.startPendingAutomaticDialogueAudits("d");
        p.notifyEpisodeJob(row);
        await drain();
        assert.equal(submissions.length,1);
        assert.equal((store.jobPayload(store.job("r")!).autoDialogueAuditAdmission as Record<string,unknown>).taskId,"asr");
        p.startPendingAutomaticDialogueAudits("d");
        await drain();
        assert.equal(submissions.length,1);
        const paused=render("paused","paused",true);
        await pipeline.pause("d");
        p.notifyEpisodeJob(paused);
        p.startPendingAutomaticDialogueAudits("d");
        await drain();
        assert.equal(submissions.length,1,"no automatic submission while paused");
        assert.equal(store.job("r")?.status,"succeeded");
        assert.equal(store.job("paused")?.status,"succeeded");
    } finally {
        await pipeline.stop();store.close();db.close();
        if(originalAuto===undefined)delete process.env.WHISPER_AUTO_AUDIT;else process.env.WHISPER_AUTO_AUDIT=originalAuto;
        if(originalDevice===undefined)delete process.env.WHISPER_DEVICE;else process.env.WHISPER_DEVICE=originalDevice;
    }
});
