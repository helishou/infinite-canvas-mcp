import test from "node:test";
import assert from "node:assert/strict";
import { structuredFolderPromptMarker,renderFolderPromptTiming } from "./folder-prompt-timing.js";
import { compileFolderPrompt } from "./folder-references.js";
import type { FolderProject } from "./folder-project.js";
function crossFixture(){
    const p:FolderProject=fixture(),ep=p.episodes.ep,scene=ep.sceneRecords.scene;
    ep.fps_num=24;ep.fps_den=1;
    const line={utteranceId:"u",speaker:"老李",speakerSubjectId:"li",sourceText:"你看，麦子熟了。",parts:[
        {shotId:"s1",text:"你看，"},{shotId:"s2",text:"麦子熟了。",offscreen:true}]};
    const u={id:"u",speakerSubjectId:"li",text:line.sourceText,start:{shotId:"s1",localFrame:24},end:{shotId:"s2",localFrame:72}};
    for(const shot of scene.shots)shot.subtitleUtterances=[u];
    const data={header:"summary: Field",shots:[{shotId:"s1",text:"Li looks up."},{shotId:"s2",text:"Cut to listener."}],footer:"Wind.",crossShotDialogue:[line]};
    const compile=()=>{
        ep.prompts.clip=structuredFolderPromptMarker+"\n"+JSON.stringify(data);
        return compileFolderPrompt(p,"ep","clip");
    };
    return {compile,data,line,u,scene};
}
test("cross-cut speech uses one voice, exact words and formal frame windows",()=>{
    const {compile}=crossFixture(),{compiledPrompt:text}=compile();
    assert.match(text,/1\.000s to 3\.250s/);
    assert.match(text,/0\.000s to 3\.000s/);
    assert.ok(text.includes("老李 (S1) speaks: <d>[Chinese] 你看，<scenetrans></d>"));
    assert.ok(text.includes("老李 (S1) speaks off screen: <d>[Chinese] <scenetrans>麦子熟了。</d>"));
    assert.equal(text.match(/<scenetrans>/g)?.length,2);
    assert.equal(text.match(/<d>/g)?.length,2);
    assert.equal(compile().compiledPrompt,text);
});
test("three-shot speech brackets the middle fragment and cannot skip a shot",()=>{
    const {compile,scene,data,line}=crossFixture();
    scene.shots.splice(1,0,{id:"mid",duration:2,characters:[]});
    scene.clips[0].shotIds.splice(1,0,"mid");
    data.shots.splice(1,0,{shotId:"mid",text:"Wheat."});
    assert.throws(compile,/consecutive shots/);
    line.parts.splice(1,0,{shotId:"mid",text:"麦子"});
    line.parts[2].text="熟了。";
    assert.ok(compile().compiledPrompt.includes("<scenetrans>麦子<scenetrans>"));
});
test("rejects changed words, duplicated speech, wrong voice and invalid timing",()=>{
    const {compile,data,line,u}=crossFixture();
    line.parts[0].text="看，";
    assert.throws(compile,/exact original/);
    line.parts[0].text="你看，";
    data.shots[0].text="<d>你看，</d>";
    assert.throws(compile,/duplicate dialogue/);
    data.shots[0].text="Field.";
    line.speakerSubjectId="other";
    assert.throws(compile,/speaker/);
    line.speakerSubjectId="li";
    u.end.localFrame=999;
    assert.throws(compile,/window/);
    u.end.localFrame=1;
    assert.ok(compile().warnings.some(w=>w.includes("cross-shot speech")));
});
const prompt=(blocks:{shotId:string;text:string}[])=>structuredFolderPromptMarker+"\n"+JSON.stringify({header:"summary: 保留原文",shots:blocks,footer:"overall_soundscape: wind"});
const blocks=[{shotId:"s1",text:"Actor turns. <d>[Chinese] 这句原文必须保留，<Picture 9> 也是原话。</d>"},{shotId:"s2",text:"No speech. A door closes."}];
function fixture(){return {root:".",project:{formatVersion:2,id:"p",title:"P",episodes:["ep"]},assets:{},inputHashes:{},episodes:{ep:{id:"ep",title:"E",scenes:["scene"],script:"",prompts:{clip:prompt(blocks)},selections:{},sceneRecords:{scene:{id:"scene",shots:[{id:"s1",duration:3.25,characters:[]},{id:"s2",duration:5,characters:[]}],clips:[{id:"clip",shotIds:["s1","s2"]}]}}}}} satisfies FolderProject;}
test("structured authored blocks use stable shot IDs and reflow only timecodes",()=>{
    const p=fixture(),before=compileFolderPrompt(p,"ep","clip");
    assert.ok(before.compiledPrompt.includes("[Shot 1] 0–3.25s\n"+blocks[0].text));
    assert.ok(before.compiledPrompt.includes("[Shot 2] 3.25–8.25s\n"+blocks[1].text));
    assert.ok(before.warnings.some(w=>w.includes("estimated")));
    p.episodes.ep.sceneRecords.scene.shots[0].duration=4;
    const after=compileFolderPrompt(p,"ep","clip");
    assert.equal(after.compiledPrompt,before.compiledPrompt.replace("0–3.25s","0–4s").replace("3.25–8.25s","4–9s"));
    assert.equal(p.episodes.ep.prompts.clip,prompt(blocks));
});
test("legacy source exact passthrough, invalid structured identities and timings fail closed",()=>{
    const p=fixture(),legacy="[Shot 1] 0–7 seconds\r\n文字 <d>原话</d>\r\n";
    assert.equal(renderFolderPromptTiming(p,"ep","clip",legacy).text,legacy);
    assert.throws(()=>renderFolderPromptTiming(p,"ep","clip",prompt([...blocks].reverse())),/shot IDs and order/);
    assert.throws(()=>renderFolderPromptTiming(p,"ep","clip",structuredFolderPromptMarker+"\n{invalid"));
    p.episodes.ep.sceneRecords.scene.shots[1].duration=13;
    assert.throws(()=>compileFolderPrompt(p,"ep","clip"),/at most 15 seconds/);
});

test("unordered three-way dialogue uses source ranges, original speaker order and one voice per person",()=>{
    const p=fixture();
    const first={utteranceId:"a",speaker:"老李",sourceText:"你🌾看",startMs:250,endMs:1000,
        parts:[{shotId:"s1",range:[0,2]},{shotId:"s2",range:[2,3],offscreen:true,listener:"老王"}]};
    const reply={utteranceId:"b",speaker:"老王",sourceText:"看见了。",startMs:1100,endMs:2600,parts:[{shotId:"s2",range:[0,4]}]};
    const again={utteranceId:"c",speaker:"老李",sourceText:"好。",startMs:2800,endMs:4400,parts:[{shotId:"s2",range:[0,2]}]};
    const compile=()=>{
        p.episodes.ep.prompts.clip=structuredFolderPromptMarker+"\n"+JSON.stringify({header:"",footer:"",
            shots:blocks.map(({shotId})=>({shotId,text:"Field."})),crossShotDialogue:[reply,again,first]});
        return compileFolderPrompt(p,"ep","clip").compiledPrompt;
    };
    const text=compile();
    assert.deepEqual(text.match(/\(S\d+\)/g),["(S1)","(S1)","(S2)","(S1)"]);
    assert.ok(text.includes("你🌾<scenetrans>")&&text.includes("老王 listens"));
    assert.equal(text.match(/<scenetrans>/g)?.length,2);
    reply.startMs=500;
    assert.throws(compile,/overlapping/);
    reply.startMs=1100;
    first.parts[1].range=[1,3];
    assert.throws(compile,/exact original/);
});
test("formal original is resolved by ID without copying the sentence into prompt JSON",()=>{
    const {compile,line}=crossFixture();
    Reflect.deleteProperty(line,"sourceText");
    Object.assign(line,{parts:[{shotId:"s1",range:[0,3]},{shotId:"s2",range:[3,8]}]});
    assert.match(compile().compiledPrompt,/麦子熟了。/);
    line.parts[1].shotId="outside";
    assert.throws(compile,/consecutive shots/);
});

test("formal per-shot slices must agree with the same complete line",()=>{
    const {scene,compile}=crossFixture();
    scene.shots[0].dialogues=[{speaker:"老李",text:"你看，",utteranceId:"u"}];
    scene.shots[1].dialogues=[{speaker:"老李",text:"麦子熟了。",utteranceId:"u"}];
    assert.match(compile().compiledPrompt,/麦子熟了/);
    scene.shots[1].dialogues=[{speaker:"老李",text:"麦子没熟。",utteranceId:"u"}];
    assert.throws(compile,/Missing formal dialogue/);
});
