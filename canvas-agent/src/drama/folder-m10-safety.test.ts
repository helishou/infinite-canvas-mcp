import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initFolderProject, readFolderProject, validateFolderProject } from "./folder-project.js";
import { applyFolderEditPlan, buildFolderEditPlan, FolderEditConflict, hashFolderFile, pendingFolderJournals } from "./folder-transactions.js";
import { recordFolderEditSnapshot, listFolderEditSnapshots, previewFolderMissingRestore, applyFolderMissingRestore } from "./folder-edit-history.js";

const episodeId = "episode-one";
const base = "episodes/" + episodeId;
const promptPath = (i: number) => base + "/prompts/clip-" + i + ".md";
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

function makeProject(t: test.TestContext) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-m10-fault-"));
    t.after(() => fs.rmSync(temp, {recursive:true, force:true}));
    const root = path.join(temp, "独立制作工程 [安全验收]");
    initFolderProject(root, {id:"m10-test", title:"独立验收"});
    const write = (relative: string, content: string) => {
        const dest = path.join(root, relative);
        fs.mkdirSync(path.dirname(dest), {recursive:true});
        fs.writeFileSync(dest, content, "utf8");
    };
    const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");
    const prompts = Array.from({length:60}, (_, index) => {
        const i = index + 1;
        return {path:promptPath(i), content:"片段 " + i + "\r\n原始独立提示词 " + i + "\r\n"};
    });
    const manifest = {formatVersion:1, id:"m10-test", title:"独立验收", episodes:[episodeId]};
    write("project.json", json(manifest));
    write(base + "/episode.json", json({id:episodeId, title:"60段", scenes:["opening"]}));
    write(base + "/script.md", "原文保持不变");
    write(base + "/scenes/opening.json", json({id:"opening",
        shots:prompts.map((_, i) => ({id:"shot-" + (i+1),duration:5,characters:[]})),
        clips:prompts.map((_, i) => ({id:"clip-" + (i+1),shotIds:["shot-" + (i+1)]}))}));
    for (const p of prompts) write(p.path,p.content);
    write("media/videos/history.mp4", "historical-output-fake-media");
    const mediaHash = hashFolderFile(root, "media/videos/history.mp4");
    write(base + "/selections.json", json({"clip-60":{file:"media/videos/history.mp4",sha256:mediaHash}}));
    const check = (expected: Map<string,string> = new Map()) => {
        const project = readFolderProject(root);
        assert.equal(Object.keys(project.episodes[episodeId].prompts).length,60);
        for (const p of prompts) assert.equal(read(p.path),expected.get(p.path) ?? p.content,p.path);
        assert.equal(hashFolderFile(root,"media/videos/history.mp4"),mediaHash);
        assert.equal(project.episodes[episodeId].selections["clip-60"].sha256,mediaHash);
    };
    check();
    return {root,read,write,prompts,check};
}

test("M10 safety: durable checkpoint recovers exactly 49/60 missing prompts while preserving later edits, media and selection", t => {
    const f = makeProject(t);
    const snapshot = recordFolderEditSnapshot(f.root, readFolderProject(f.root,{includeSourceFiles:true}), {kind:"checkpoint"});
    const survivor = promptPath(55);
    f.write(survivor,"保留后来独立修改\n");
    for (const p of f.prompts.slice(0,49)) fs.unlinkSync(path.join(f.root,p.path));
    assert.equal(fs.readdirSync(path.join(f.root,base,"prompts")).length,11);
    assert.equal(validateFolderProject(f.root).valid,false);
    const plan = previewFolderMissingRestore(f.root,snapshot.id,episodeId);
    assert.equal(plan.missing.length,49);
    assert.deepEqual(plan.missing.map(p=>p.path).sort(),f.prompts.slice(0,49).map(p=>p.path).sort());
    const result = applyFolderMissingRestore(f.root,plan);
    assert.equal(result.restored,49);
    assert.equal(result.mediaSubmitted,false);
    assert.equal(fs.readdirSync(path.join(f.root,base,"prompts")).length,60);
    f.check(new Map([[survivor,"保留后来独立修改\n"]]));
});

test("M10 safety: disjoint plans from one original revision preserve each other; a competing target is still a conflict", t => {
    const f = makeProject(t);
    const basis = readFolderProject(f.root).inputHashes;
    const a = promptPath(1), b = promptPath(2), c = promptPath(3);
    const makePlan = (p:string, after:string) => buildFolderEditPlan(basis,[{path:p,after}],{readPaths:[base + "/scenes/opening.json"]});
    const planA = makePlan(a,"Agent A writes one prompt");
    const planB = makePlan(b,"Agent B writes another prompt");
    const planC = makePlan(c,"Agent C writes stale prompt");
    assert.equal(applyFolderEditPlan(f.root,planA).writes,1);
    assert.equal(applyFolderEditPlan(f.root,planB).writes,1);
    f.write(c,"External editor changed target");
    assert.throws(()=>applyFolderEditPlan(f.root,planC),(err: unknown)=>err instanceof FolderEditConflict && err.paths.includes(c));
    f.check(new Map([[a,"Agent A writes one prompt"],[b,"Agent B writes another prompt"],[c,"External editor changed target"]]));
    assert.equal(applyFolderEditPlan(f.root,planA).status,"already-applied");
});

test("M10 safety: interrupted 49-file transaction resumes exact immutable plan without losing any prompt", t => {
    const f = makeProject(t);
    const edits = f.prompts.slice(0,49).map((p,i)=>({path:p.path,after:"Updated " + (i+1) + "\n"}));
    const plan = buildFolderEditPlan(readFolderProject(f.root).inputHashes,edits,{readPaths:[base + "/scenes/opening.json"]});
    const originalRename = fs.renameSync;
    let sourceWrites=0;
    const rename=t.mock.method(fs,"renameSync",(source:fs.PathLike,dest:fs.PathLike)=>{
        // Fail the next source replacement before it happens, as a real busy
        // destination can; journal/history writes remain operational.
        if(String(dest).startsWith(path.join(f.root,base,"prompts")+path.sep) && ++sourceWrites===23)
            throw Object.assign(new Error("injected interrupted prompt commit"),{code:"EPERM"});
        originalRename(source,dest);
    });
    try { assert.throws(()=>applyFolderEditPlan(f.root,plan),/injected interrupted prompt commit/); }
    finally { rename.mock.restore(); }
    assert.deepEqual(pendingFolderJournals(f.root),[plan.id]);
    // The injected write didn't delete the old target or any uncommitted file.
    assert.equal(fs.readdirSync(path.join(f.root,base,"prompts")).filter(n=>n.endsWith(".md")).length,60);
    assert.equal(f.read(edits[22].path),f.prompts[22].content);
    const survivor = promptPath(60);
    f.write(survivor,"independent external edit after interruption");
    const result = applyFolderEditPlan(f.root,JSON.parse(JSON.stringify(plan)));
    assert.equal(result.status,"applied");
    assert.equal(result.writes,27);
    assert.equal(result.mediaSubmitted,false);
    assert.deepEqual(pendingFolderJournals(f.root),[]);
    f.check(new Map([...edits.map(p=>[p.path,p.after] as const),[survivor,"independent external edit after interruption"]]));
});

test("M10 safety: completed authoring edit independently leaves recoverable durable before and after versions", t => {
    const f=makeProject(t), target=promptPath(12);
    const before=readFolderProject(f.root);
    const plan=buildFolderEditPlan(before.inputHashes,[{path:target,after:"New authoring revision"}],{readPaths:[base+"/scenes/opening.json"]});
    assert.equal(applyFolderEditPlan(f.root,plan).writes,1);
    const snapshots=listFolderEditSnapshots(f.root);
    const pre=snapshots.find(s=>s.kind==="before" && s.operationId===plan.id);
    const post=snapshots.find(s=>s.kind==="after" && s.operationId===plan.id);
    assert.ok(pre,"automatic before-version must exist after transaction cleanup");
    assert.ok(post,"automatic after-version must exist after transaction cleanup");
    assert.equal(pre.files[target],before.inputHashes[target]);
    assert.equal(post.files[target],hashFolderFile(f.root,target));
    assert.notEqual(pre.files[target],post.files[target]);
    fs.unlinkSync(path.join(f.root,target));
    const restore=previewFolderMissingRestore(f.root,post.id,episodeId);
    assert.equal(applyFolderMissingRestore(f.root,restore).restored,1);
    f.check(new Map([[target,"New authoring revision"]]));
});

test("M10 safety: recovery preview never overwrites a missing path recreated by an external editor",t=>{
    const f=makeProject(t), target=promptPath(42);
    const snapshot=recordFolderEditSnapshot(f.root,readFolderProject(f.root,{includeSourceFiles:true}),{kind:"checkpoint"});
    fs.unlinkSync(path.join(f.root,target));
    const plan=previewFolderMissingRestore(f.root,snapshot.id,episodeId);
    f.write(target,"New prompt from independent editor");
    assert.throws(()=>applyFolderMissingRestore(f.root,plan),/preview again/);
    f.check(new Map([[target,"New prompt from independent editor"]]));
});

test("M10 safety: interrupted batch does not publish later writes if a declared dependency changes",t=>{
    const f=makeProject(t), scene=base+"/scenes/opening.json";
    const edits = f.prompts.slice(0,3).map((p,i)=>({path:p.path,after:"Updated " + (i+1)}));
    const plan=buildFolderEditPlan(readFolderProject(f.root).inputHashes,edits,{readPaths:[scene]});
    const originalRename=fs.renameSync;
    const rename=t.mock.method(fs,"renameSync",(source:fs.PathLike,dest:fs.PathLike)=>{
        if(String(dest)===path.join(f.root,edits[1].path))
            throw Object.assign(new Error("injected interruption"),{code:"EPERM"});
        originalRename(source,dest);
    });
    try { assert.throws(()=>applyFolderEditPlan(f.root,plan),/injected interruption/); }
    finally { rename.mock.restore(); }
    assert.equal(f.read(edits[0].path),edits[0].after);
    const changedScene=JSON.parse(f.read(scene));
    changedScene.shots[0].duration=6;
    f.write(scene,json(changedScene));
    assert.throws(()=>applyFolderEditPlan(f.root,plan),(err:unknown)=>err instanceof FolderEditConflict&&err.paths.includes(scene));
    assert.equal(f.read(edits[1].path),f.prompts[1].content);
    assert.equal(f.read(edits[2].path),f.prompts[2].content);
    assert.deepEqual(pendingFolderJournals(f.root),[plan.id]);
});
