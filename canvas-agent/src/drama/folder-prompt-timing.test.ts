import test from "node:test";
import assert from "node:assert/strict";
import { structuredFolderPromptMarker,renderFolderPromptTiming } from "./folder-prompt-timing.js";
import { compileFolderPrompt } from "./folder-references.js";
import type { FolderProject } from "./folder-project.js";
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
