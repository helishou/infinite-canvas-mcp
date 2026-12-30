import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { initFolderProject, readFolderProject } from "@basketikun/canvas-agent/drama/folder-project";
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
    put("episodes/ep/selections.json",{});
    const missing=await previewFolderDelivery(read(),request);assert.equal(missing.preview.missingSegments,1);
    await assert.rejects(prepareFolderDelivery(read(),{...request,revision:missing.preview.revision,allowHistorical:true}),/complete measured episode/);
});
