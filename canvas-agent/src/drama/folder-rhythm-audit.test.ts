import test from "node:test";
import assert from "node:assert/strict";
import {auditStoryboardRhythm,auditFolderRhythm} from "./folder-rhythm-audit.js";
import {structuredFolderPromptMarker} from "./folder-prompt-timing.js";
import type {FolderProject} from "./folder-project.js";

const make=(count:number,totalSeconds:number)=>{
    const durations=Array.from({length:count},(_,i)=>i===count-1?totalSeconds-(count-1)*Math.floor(totalSeconds/count*1000)/1000:Math.floor(totalSeconds/count*1000)/1000),shots=durations.map((duration,i)=>({id:"shot-"+i,duration,characters:[]}));
    return {shots,clips:shots.map((s,i)=>({id:"clip-"+i,shotIds:[s.id]}))};
};
test("151 seconds 21 formal shots reports +105.44% above standard 3.5s, 43 shots near target",()=>{
    const options={settings:{Pacing:"standard",SegmentMode:"range",SegmentMinSeconds:4,SegmentMaxSeconds:15}};
    const before=auditStoryboardRhythm(make(21,151),options),after=auditStoryboardRhythm(make(43,151),options);
    assert.equal(before.metrics.totalSeconds,151);
    assert.equal(before.metrics.shotCount,21);
    assert.equal(before.metrics.averageShotSeconds,7.19);
    assert.equal(before.metrics.averageDeviationPercent,105.44);
    assert.equal(before.metrics.targetShotCount,43);
    assert.equal(before.metrics.longShots,21);
    assert.equal(after.metrics.shotCount,43);
    assert.equal(after.metrics.averageShotSeconds,3.51);
    assert.equal(after.metrics.averageDeviationPercent,0.33);
    assert.equal(after.metrics.longShots,0);
    assert.equal(before.findings.some(x=>x.severity==="error"),false);
    assert.equal(before.qualityVerified,false);
    assert.equal(before.mediaSubmitted,false);
});

test("structural hard duration and dialogue timing errors differ from advisory pacing and custom speech",()=>{
    const utterance={id:"u",text:"一二三四五六七八九十",start:{shotId:"s1",localFrame:0},end:{shotId:"s1",localFrame:24}};
    const bad={id:"bad",text:"一句",start:{shotId:"s2",localFrame:1},end:{shotId:"s2",localFrame:999}};
    const input={fps:24,shots:[{id:"s1",duration:7,subtitleUtterances:[utterance]},{id:"s2",duration:9,subtitleUtterances:[utterance,bad]}],
        clips:[{id:"c",shotIds:["s1","s2"]}]};
    const audit=auditStoryboardRhythm(input,{settings:{Pacing:"standard",Dialogue:"custom",SpeechRate:2,LinePauseMs:1000}});
    assert.equal(audit.metrics.utteranceCount,2);assert.equal(audit.metrics.timedUtteranceCount,1);
    assert.equal(audit.metrics.spokenOverBudget,1);
    assert.ok(audit.findings.some(x=>x.code==="CLIP_DURATION_EXCEEDS_LIMIT"&&x.severity==="error"));
    assert.ok(audit.findings.some(x=>x.code==="UTTERANCE_TIMING_INVALID"&&x.utteranceId==="bad"));
    assert.ok(audit.findings.some(x=>x.code==="UTTERANCE_SPEECH_OVER_BUDGET"&&x.severity==="warning"));
    assert.ok(audit.findings.every(x=>x.utteranceId!=="u"||x.severity!=="error"));
});
test("folder audit marks legacy structure unknown, structured mismatches exact and scoped reports no prompt rewriting",()=>{
    const scene={id:"scene",shots:[{id:"s1",duration:3,characters:[]},{id:"s2",duration:4,characters:[]},{id:"s3",duration:3,characters:[]}],
        clips:[{id:"legacy",shotIds:["s1"]},{id:"structured",shotIds:["s2"]},{id:"invalid",shotIds:["s3"]}]};
    const prompts={legacy:"Legacy [Shot 2] 0-22s including stage directions",structured:structuredFolderPromptMarker+"\n"+JSON.stringify({header:"",footer:"",shots:[{shotId:"s2",text:"No dialogue"}]}),
        invalid:structuredFolderPromptMarker+"\n"+JSON.stringify({header:"",footer:"",shots:[{shotId:"wrong",text:"Wrong identity"}]})};
    const project={root:".",project:{formatVersion:1,id:"p",title:"P",episodes:["ep"]},assets:{},inputHashes:{},
        episodes:{ep:{id:"ep",title:"Episode",scenes:["scene"],sceneRecords:{scene},script:"Story",prompts,selections:{},fps_num:24,fps_den:1}}} as FolderProject;
    const before=JSON.stringify(project),full=auditFolderRhythm(project,"ep",{settings:{Pacing:"standard"}});
    assert.deepEqual(full.promptStates.map(p=>p.structure),["legacy-unknown","structured","invalid"]);
    assert.ok(full.findings.some(f=>f.clipId==="invalid"&&f.code==="PROMPT_STRUCTURE_INVALID"&&f.severity==="error"));
    assert.ok(!full.findings.some(f=>f.clipId==="legacy"&&f.severity==="error"));
    const scoped=auditFolderRhythm(project,"ep",{clipIds:["legacy"]});
    assert.equal(scoped.metrics.clipCount,1);assert.equal(scoped.metrics.shotCount,1);
    assert.equal(scoped.scope,"clips");
    assert.equal(JSON.stringify(project),before);
});
