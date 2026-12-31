import test from "node:test";
import assert from "node:assert/strict";
import {resolveProductionSubtitles} from "@basketikun/canvas-agent/drama/production-subtitles";
import {structuredFolderPromptMarker} from "@basketikun/canvas-agent/drama/folder-prompt-timing";
import type {FolderEpisode} from "@basketikun/canvas-agent/drama/folder-project";
import {folderSubtitleSource} from "./folder-subtitles.js";

function sample(timed:boolean):FolderEpisode{
    const shots=["a","b"].map(id=>({id,duration:3,characters:[]}));
    const prompt=structuredFolderPromptMarker+"\n"+JSON.stringify({
        header:"",footer:"",shots:shots.map(s=>({shotId:s.id,text:"Field."})),
        crossShotDialogue:[{utteranceId:"u",speaker:"李",sourceText:"你好世界",...(timed?{startMs:500,endMs:2000}:{}),
            parts:[{shotId:"a",range:[0,2]},{shotId:"b",range:[2,4],offscreen:true}]}],
    });
    return {id:"ep",title:"Episode",script:"",scenes:["s"],selections:{},fps_num:24,fps_den:1,prompts:{c:prompt},
        sceneRecords:{s:{id:"s",shots,clips:[{id:"c",shotIds:["a","b"]}]}}};
}
test("verified cross-cut subtitles project exact ranges and local timing without control tokens",()=>{
    const ep=sample(true),before=JSON.stringify(ep);
    const result=resolveProductionSubtitles(folderSubtitleSource(ep,new Set(["c"])));
    assert.equal(result.lines.length,1);
    assert.deepEqual(result.tracks[0].cues.map(c=>[c.text,c.startFrame,c.endFrame]),[["你好",12,72],["世界",72,120]]);
    assert.equal(JSON.stringify(ep),before);
});
test("no subtitle timing inferred for unverified takes or missing author time",()=>{
    for(const [ep,ids] of [[sample(true),[]],[sample(false),["c"]]] as const){
        assert.equal(resolveProductionSubtitles(folderSubtitleSource(ep,new Set(ids))).tracks.length,0);
    }
});
