import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { initFolderProject, readFolderProject } from "@basketikun/canvas-agent/drama/folder-project";
import { appendFolderHistory, folderClipInput, folderExecutionHash } from "@basketikun/canvas-agent/drama/folder-execution";
import { previewFolderDelivery, prepareFolderDelivery } from "./folder-delivery.js";
import { JianyingZipWriter, writeJianyingExport } from "./jianying-export.js";
const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
test("folder delivery requires exact measured selection, explicit historical review, and preserves source/video bytes",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-delivery-")),root=path.join(tmp,"目录");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    initFolderProject(root,{id:"show",title:"Show"});
    const put=(f:string,value:unknown)=>{const file=path.join(root,f);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==="string"||Buffer.isBuffer(value)?value:JSON.stringify(value));};
    const video=Buffer.from(fs.readFileSync(new URL("../../../web/tests/folder-project-video.webm.base64",import.meta.url),"utf8"),"base64");
    put("project.json",{formatVersion:1,id:"show",title:"Show",episodes:["ep"]});
    put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});
    put("episodes/ep/script.md","original");
    put("episodes/ep/scenes/sc.json",{id:"sc",shots:[{id:"s",duration:5,characters:[]}],clips:[{id:"c",shotIds:["s"]}]});
    put("episodes/ep/prompts/c.md","original");
    const selected="media/videos/take.webm";
    put("episodes/ep/selections.json",{c:{file:selected}});put(selected,video);
    const read=()=>readFolderProject(root,{includeSourceFiles:true});
    const request={episodeId:"ep"},preview=await previewFolderDelivery(read(),request);
    assert.equal(preview.preview.totalSegments,1);
    if(preview.preview.missingSegments){
        await assert.rejects(prepareFolderDelivery(read(),{...request,revision:preview.preview.revision,allowHistorical:true}),/complete measured episode/);
        // Real byte/ffprobe test must run where the media tool is available.
        if((preview.segments[0].provenanceBlocked??"").includes("cannot be measured")){t.skip("ffprobe unavailable in this environment");return;}
    }
    assert.equal(preview.preview.availableSegments,1);assert.equal(preview.preview.segments[0].durationEstimated,false);
    assert.equal(preview.unknownInputs,1);
    await assert.rejects(prepareFolderDelivery(read(),{...request,revision:preview.preview.revision,allowHistorical:false}),/explicit review/);
    const {draft,evidence}=await prepareFolderDelivery(read(),{...request,revision:preview.preview.revision,allowHistorical:true});
    const chunks:Uint8Array[]=[];const writer=new JianyingZipWriter(chunk=>{chunks.push(chunk);});
    await writeJianyingExport(draft,writer,evidence);
    const zip=unzipSync(Buffer.concat(chunks)),manifest=JSON.parse(strFromU8(zip["manifest.json"]));
    assert.equal(manifest.media[0].sha256,digest(video));assert.equal(manifest.media[0].archiveVerified,false);
    assert.deepEqual(manifest.delivery.inputEvidence,[{clipId:"c",provenance:"unrecorded",inputOutdated:null}]);
    assert.equal(manifest.subtitles.captionCount,0);assert.deepEqual(Buffer.from(zip[manifest.media[0].path]),video);
    assert.deepEqual(fs.readFileSync(path.join(root,selected)),video);assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/c.md"),"utf8"),"original");
    put("episodes/ep/selections.json",{c:{file:selected,sha256:digest(video)}});
    const verified=await previewFolderDelivery(read(),request);
    assert.notEqual(verified.preview.revision,preview.preview.revision);
    await assert.rejects(prepareFolderDelivery(read(),{...request,revision:preview.preview.revision,allowHistorical:true}),/changed/);
    // Only a current authored dialogue and its exact selected-take input
    // can produce subtitles. The historical SRT is never copied blindly.
    const utterance={id:"u",text:"你好",speakerName:"老师",start:{shotId:"s"}};
    const scene={id:"sc",shots:[{id:"s",duration:5,characters:[],dialogues:[{speaker:"老师",text:"你好"}],
        utterance_refs:[{utteranceId:"u",textStart:0,textEnd:2,localStartFrame:0,localEndFrame:2}],subtitleUtterances:[utterance]}],clips:[{id:"c",shotIds:["s"]}]};
    put("episodes/ep/scenes/sc.json",scene);
    put(".canvas/migration/ep/subtitles.srt","OLD SUBTITLE");
    const id=randomUUID(),attemptId=randomUUID(),taskId="folder-video-"+"a".repeat(64);
    // A fixture execution receipt is isolated and contains exact frozen inputs.
    const input={clip:folderClipInput(read(),"ep","c"),model:"fixed",workflowRevision:"v1:"+"b".repeat(64),engineModel:"fixed",channelId:"test",routeHash:"c".repeat(64)};
    const inputHash=folderExecutionHash(input);
    appendFolderHistory(read(),{version:1,kind:"attempt",id:attemptId,projectId:"show",scope:"d".repeat(64),taskId,createdAt:"2026-01-01",inputHash,input});
    appendFolderHistory(read(),{version:1,kind:"take",id,projectId:"show",episodeId:"ep",clipId:"c",createdAt:"2026-01-01",file:selected,sha256:digest(video),source:"execution",taskId,attemptId,inputHash,engineTaskId:"engine",requestId:"request",actualReferences:[]});
    put("episodes/ep/selections.json",{c:{file:selected,sha256:digest(video),takeId:id}});
    const current=await previewFolderDelivery(read(),request);
    assert.equal(current.preview.captionCount,1);
    assert.equal(current.preview.subtitleReport?.timedLines,1);
    const withCaptions=await prepareFolderDelivery(read(),{...request,revision:current.preview.revision,allowHistorical:false});
    assert.match(withCaptions.draft.subtitleFiles["subtitles/main.srt"],/你好/);
    assert.doesNotMatch(withCaptions.draft.subtitleFiles["subtitles/main.srt"],/OLD SUBTITLE/);
    put("episodes/ep/scenes/sc.json",{...scene,shots:[{...scene.shots[0],dialogues:[{speaker:"老师",text:"再见"}]}]});
    const stale=await previewFolderDelivery(read(),request);
    assert.equal(stale.preview.staleSegments,1);
    assert.equal(stale.preview.captionCount,0);
    assert.equal(stale.preview.subtitleReport?.unresolvedLines,1);
    await assert.rejects(prepareFolderDelivery(read(),{...request,revision:current.preview.revision,allowHistorical:true}),/changed/);
    const unresolved=await prepareFolderDelivery(read(),{...request,revision:stale.preview.revision,allowHistorical:true});
    assert.equal(unresolved.draft.subtitleFiles["subtitles/main.srt"],undefined);
    assert.match(unresolved.draft.subtitleFiles["subtitles/待核对台词.csv"],/再见/);
    put("episodes/ep/selections.json",{});
    const missing=await previewFolderDelivery(read(),request);assert.equal(missing.preview.missingSegments,1);
    await assert.rejects(prepareFolderDelivery(read(),{...request,revision:missing.preview.revision,allowHistorical:true}),/complete measured episode/);
});
