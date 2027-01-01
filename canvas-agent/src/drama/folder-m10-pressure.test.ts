import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {initFolderProject, readFolderProject, hashFolderFile} from "./folder-project.js";
import {buildFolderEditPlan, folderSelectionVersion, applyFolderEditPlan, pendingFolderJournals} from "./folder-transactions.js";

function fixture(t:test.TestContext){
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-m10-process-")),root=path.join(tmp,"独立工程");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    initFolderProject(root,{id:"production",title:"Production"});
    const put=(file:string,value:unknown)=>{
        const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    const episodes=["first","second","third"];
    put("project.json",{formatVersion:1,id:"production",title:"Production",episodes});
    for(const id of episodes){
        const base="episodes/"+id;
        put(base+"/episode.json",{id,title:id,scenes:["scene"]});
        put(base+"/script.md","Original script");
        put(base+"/scenes/scene.json",{id:"scene",shots:[{id:"shot",duration:5,characters:[]},{id:"shot2",duration:5,characters:[]}],clips:[{id:"clip",shotIds:["shot"]},{id:"sibling",shotIds:["shot2"]}]});
        put(base+"/prompts/clip.md","Original prompt");
        put(base+"/prompts/sibling.md","Original sibling");
        put(base+"/selections.json",{clip:{file:"media/videos/original.mp4"}});
    }
    put("media/videos/original.mp4","Original video fixture");
    for(let i=0;i<10;i++)put("media/videos/candidate-"+i+".mp4","Candidate "+i);
    return {root,tmp,put,episodes};
}

type WorkerResult={ok:boolean;result?:{writes:number};name?:string;message?:string};
const transactionModule=new URL("./folder-transactions.ts",import.meta.url).href;
async function workers(t:test.TestContext,root:string,tmp:string,requests:unknown[]):Promise<WorkerResult[]>{
    const gate=path.join(tmp,"start-gate-"+requests.length+"-"+Date.now());
    const program=`
        import fs from "node:fs";
        import {applyFolderEditPlan,selectFolderVideo} from ${JSON.stringify(transactionModule)};
        const req=JSON.parse(process.argv[1]);
        process.stdout.write("ready\\n");
        const gate=req.gate;
        const wait=new Int32Array(new SharedArrayBuffer(4));
        while(!fs.existsSync(gate))Atomics.wait(wait,0,0,10);
        try {
            const result=req.kind==="edit"?applyFolderEditPlan(req.root,req.plan):selectFolderVideo(req.root,req.episodeId,req.clipId,req.selection,req.basis,"production");
            process.stdout.write(JSON.stringify({ok:true,result})+"\\n");
        } catch(error) {
            process.stdout.write(JSON.stringify({ok:false,name:error.name,message:error.message})+"\\n");
        }
    `;
    const jobs=requests.map(request=>{
        // An actual isolated Node process uses the same installed TypeScript
        // loader as the test runner; no simulated mutex or in-process Promise.
        const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",program,JSON.stringify({...(request as object),root,gate})],
            {cwd:fileURLToPath(new URL("../",import.meta.url)),stdio:["ignore","pipe","pipe"]});
        t.after(()=>{if(child.exitCode===null)child.kill();});
        let stdout="",stderr="",readyResolve:()=>void,readyReject:(error:Error)=>void;
        const ready=new Promise<void>((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});
        child.stdout.on("data",chunk=>{stdout+=chunk;if(stdout.includes("ready\n"))readyResolve();});
        child.stderr.on("data",chunk=>stderr+=chunk);
        const done=new Promise<WorkerResult>((resolve,reject)=>{
            child.on("error",error=>{readyReject(error);reject(error);});
            child.on("close",code=>{
                if(code!==0){const error=Error("Child error "+code+": "+stderr);readyReject(error);reject(error);return;}
                try{resolve(JSON.parse(stdout.trim().split("\n").at(-1)!));}catch(error){reject(error);}
            });
        });
        // Avoid an unhandled rejection if child fails before start barrier.
        void done.catch(()=>{});
        return {ready,done};
    });
    await Promise.all(jobs.map(j=>j.ready));
    fs.writeFileSync(gate,"go");
    return Promise.all(jobs.map(j=>j.done));
}

test("three independent episode edits from the same revision commit in three processes without losing sibling contents", {timeout:30000}, async t=>{
    const f=fixture(t),basis=readFolderProject(f.root).inputHashes;
    const results=await workers(t,f.root,f.tmp,f.episodes.map(episodeId=>({kind:"edit",plan:buildFolderEditPlan(basis,
        [{path:"episodes/"+episodeId+"/prompts/clip.md",after:"Edited "+episodeId}],{readPaths:["episodes/"+episodeId+"/scenes/scene.json"]})})));
    assert.deepEqual(results.map(r=>r.result?.writes),[1,1,1],JSON.stringify(results));
    const after=readFolderProject(f.root);
    for(const ep of f.episodes){
        assert.equal(after.episodes[ep].prompts.clip,"Edited "+ep);
        assert.equal(after.episodes[ep].prompts.sibling,"Original sibling");
        assert.equal(after.episodes[ep].selections.clip.file,"media/videos/original.mp4");
    }
    assert.deepEqual(pendingFolderJournals(f.root),[]);
});

test("10 processes selecting different takes for one Clip with same CAS version produce one commit and nine conflicts",{timeout:30000},async t=>{
    const f=fixture(t),p=readFolderProject(f.root),episodeId="first",clipId="clip";
    const basis={selectionVersion:folderSelectionVersion(p,episodeId,clipId)};
    const requests=Array.from({length:10},(_,i)=>{
        const file="media/videos/candidate-"+i+".mp4";
        return {kind:"select",episodeId,clipId,basis,selection:{file,sha256:hashFolderFile(f.root,file)}};
    });
    const results=await workers(t,f.root,f.tmp,requests);
    const winners=results.flatMap((r,i)=>r.ok?[i]:[]);
    const current=readFolderProject(f.root);
    const diagnostics=JSON.stringify({results,selected:current.episodes.first.selections.clip,
        pending:pendingFolderJournals(f.root),mediaCount:fs.readdirSync(path.join(f.root,"media/videos")).length});
    assert.equal(winners.length,1,diagnostics);
    assert.equal(results[winners[0]].result?.writes,1,diagnostics);
    assert.equal(results.filter(r=>r.name==="FolderEditConflict").length,9,diagnostics);
    assert.equal(current.episodes.first.selections.clip.file,requests[winners[0]].selection.file);
    assert.equal(current.episodes.second.selections.clip.file,"media/videos/original.mp4");
    assert.equal(fs.readdirSync(path.join(f.root,"media/videos")).length,11);
    assert.deepEqual(pendingFolderJournals(f.root),[]);
});

test("injected interrupted multi-file edit keeps every source recoverable",t=>{
    const f=fixture(t),base="episodes/first/prompts/",a=base+"clip.md",b=base+"sibling.md";
    const plan=buildFolderEditPlan(readFolderProject(f.root).inputHashes,[{path:a,after:"First update"},{path:b,after:"Second update"}],{readPaths:["episodes/first/scenes/scene.json"]});
    const fn=fs.renameSync,interruption=t.mock.method(fs,"renameSync",(from:fs.PathLike,to:fs.PathLike)=>{
        if(String(to)===path.join(f.root,b))throw Error("injected second publish failure");
        fn(from,to);
    });
    try{assert.throws(()=>applyFolderEditPlan(f.root,plan),/injected second publish failure/);}
    finally{interruption.mock.restore();}
    assert.deepEqual(pendingFolderJournals(f.root),[plan.id]);
    assert.equal(fs.readFileSync(path.join(f.root,a),"utf8"),"First update");
    assert.equal(fs.readFileSync(path.join(f.root,b),"utf8"),"Original sibling");
    assert.throws(()=>readFolderProject(f.root),/Resume the original folder edit plan/);
    assert.equal(applyFolderEditPlan(f.root,plan).writes,1);
    assert.equal(readFolderProject(f.root).episodes.first.prompts.sibling,"Second update");
});

test("a full cooperating commit occurring during a snapshot read invalidates the official mixed view",t=>{
    const f=fixture(t),base="episodes/first/prompts/",a=base+"clip.md",b=base+"sibling.md";
    const plan=buildFolderEditPlan(readFolderProject(f.root).inputHashes,[{path:a,after:"First update"},{path:b,after:"Second update"}],{readPaths:["episodes/first/scenes/scene.json"]});
    const original=fs.readFileSync;
    let fired=false;
    const mock=t.mock.method(fs,"readFileSync",(...args:any[])=>{
        const result=(original as any)(...args);
        if(!fired&&String(args[0])===path.join(f.root,a)){
            fired=true;
            assert.equal(applyFolderEditPlan(f.root,plan).writes,2);
        }
        return result;
    });
    try {assert.throws(()=>readFolderProject(f.root),/cooperating folder writer changed/);}
    finally{mock.mock.restore();}
    assert.equal(fired,true);
    const project=readFolderProject(f.root);
    assert.equal(project.episodes.first.prompts.clip,"First update");
    assert.equal(project.episodes.first.prompts.sibling,"Second update");
});
