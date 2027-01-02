import assert from "node:assert/strict";
import test from "node:test";
import {buildFolderDirectorPack} from "./folder-director-pack";
import {orderedPackGroups,packStoryboard} from "./director-pack";
import {packToZip,zipToPack} from "./director-pack-io";
import type {FolderPackEpisode} from "@/services/folder-project-api";

const png=Uint8Array.from([137,80,78,71,13,10,26,10,1]);
const jpg=Uint8Array.from([255,216,255,2]);
const ep:FolderPackEpisode={episodeId:"e",title:"Episode",fpsNum:24,fpsDen:1,clips:[
    {clipId:"a",sceneId:"s",prompt:"<Picture 1> then <Picture 2>",size:"864x480",shots:[
        {duration:25/24,visual:"First",dialogues:[{speaker:"A",text:"你好"}]},
        {duration:23/24,visual:"Second"}],
        references:[{picture:2,role:"character_identity",assetId:"hero",lookId:"main",purpose:"identity",name:"Hero",file:"hero",sha256:"b".repeat(64)},
            {picture:1,role:"scene",assetId:"room",lookId:"main",purpose:"environment",name:"Room",file:"room",sha256:"a".repeat(64)}]},
    {clipId:"b",sceneId:"s",prompt:"Second",size:"864x480",shots:[{duration:3,visual:"Third"}],references:[],
        incomingBoundary:{from:"a",to:"b",tailFrame:false,motionContext:true,videoContinuation:false}}
]};
test("file director pack keeps exact prompt, frames, Picture order, roles and adjacent continuation",async()=>{
    const pack=await buildFolderDirectorPack(ep,{media:true,prompts:true},async r=>r.file==="room"?png:jpg);
    const roundtrip=zipToPack(packToZip(pack));
    assert.deepEqual(roundtrip.timeline.segments.map(s=>[s.id,s.frameCount,s.prompt]),[["a",48,ep.clips[0].prompt],["b",72,"Second"]]);
    assert.equal(roundtrip.timeline.segments[1].motionContextFromPrev,true);
    assert.deepEqual(packStoryboard(roundtrip.timeline).map(s=>s.durationFrames),[25,23,72]);
    assert.equal(packStoryboard(roundtrip.timeline)[0].dialogues[0].text,"你好");
    const imgs=orderedPackGroups(roundtrip)[0].images;
    assert.deepEqual(imgs.map(x=>[x.name,x.role,[...x.bytes]]),[["Picture1.png","scene",[...png]],["Picture2.jpg","character_identity",[...jpg]]]);
    assert.deepEqual([roundtrip.pack.output.width,roundtrip.pack.output.height],[864,480]);
});
test("media only and prompt only do not fetch unrequested files or invent an input",async()=>{
    const media=await buildFolderDirectorPack(ep,{media:true,prompts:false},async r=>r.file==="room"?png:jpg);
    assert.equal(media.timeline.shots.length,0);assert.equal(media.timeline.segments[0].prompt,"");
    const prompt=await buildFolderDirectorPack(ep,{media:false,prompts:true},async()=>{throw Error("unexpected media read");});
    assert.equal(prompt.groups.every(g=>!g.images.length&&!g.segment.refs.length),true);
    const broken=structuredClone(ep);broken.clips[0].references[1].picture=2;
    await assert.rejects(buildFolderDirectorPack(broken,{media:true,prompts:true},async()=>png),/编号/);
    await assert.rejects(buildFolderDirectorPack(ep,{media:true,prompts:true},async()=>{throw Error("changed digest");}),/changed digest/);
    const fractional=structuredClone(ep);fractional.clips[0].shots[0].duration=1.001;
    await assert.rejects(buildFolderDirectorPack(fractional,{media:false,prompts:true},async()=>png),/帧数/);
});

test("import preparation preserves original frames, order, bytes, and literal prompt without model calls",async()=>{
    const {folderDirectorPackRequest}=await import("./folder-director-pack");
    const pack=await buildFolderDirectorPack(ep,{media:true,prompts:true},async r=>r.file==="room"?png:jpg);
    const options={media:true,prompts:true,packName:"Test",episodeId:"empty",expectedHash:"a".repeat(64)};
    const wire=await folderDirectorPackRequest(zipToPack(packToZip(pack)),options);
    assert.deepEqual(wire.segments[0].shots.map(s=>s.frames),[25,23]);
    assert.equal(wire.segments[0].prompt,ep.clips[0].prompt);
    assert.deepEqual(wire.segments[0].pictures.map(p=>[p.role,p.base64]),[["scene",Buffer.from(png).toString("base64")],["character_identity",Buffer.from(jpg).toString("base64")]]);
    assert.equal(wire.segments[1].motionContext,true);
    pack.timeline.segments[0].negativePrompt="Must not be lost";
    await assert.rejects(folderDirectorPackRequest(pack,options),/负面提示词/);
});
