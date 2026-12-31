import test from "node:test";
import assert from "node:assert/strict";
import {folderEpisodeContinuity,assertFolderContinuityExecutable} from "./folder-continuity.js";
import type {FolderProject,FolderEpisode} from "./folder-project.js";
const edge={from:"A",to:"B",tailFrame:false,motionContext:false,reason:"explicit cut"};
function episode(boundaries:FolderEpisode["boundaries"]):FolderEpisode{
    return {id:"ep",title:"Ep",scenes:["one","two"],sceneRecords:{one:{id:"one",shots:[],clips:[{id:"A",shotIds:["a"]}]},two:{id:"two",shots:[],clips:[{id:"B",shotIds:["b"]},{id:"C",shotIds:["c"]}]}},script:"",prompts:{},selections:{},boundaries};
}
function project(ep:FolderEpisode):FolderProject{return {root:".",project:{id:"p",title:"P",formatVersion:1,episodes:["ep"]},assets:{},episodes:{ep},inputHashes:{}};}
test("folder continuity reports unknown, explicit cuts and conflicts across scene transitions without implying a visual review",()=>{
    assert.equal(folderEpisodeContinuity(episode(undefined)).rows[0].status,"unreviewed");
    const cut=episode([edge]);assert.equal(folderEpisodeContinuity(cut).rows[0].status,"cut");assert.doesNotThrow(()=>assertFolderContinuityExecutable(project(cut),"ep","B"));
    for(const method of [{tailFrame:true},{motionContext:true},{videoContinuation:true}]){
        const linked=episode([{...edge,...method}]);const row=folderEpisodeContinuity(linked).rows[0];
        assert.equal(row.status,"continuation");assert.throws(()=>assertFolderContinuityExecutable(project(linked),"ep","B"),/FOLDER_CONTINUITY_REVIEW_REQUIRED/);
        assert.doesNotThrow(()=>assertFolderContinuityExecutable(project(linked),"ep","C"));
    }
    const conflicting=episode([{...edge,tailFrame:true,videoContinuation:true}]);assert.equal(folderEpisodeContinuity(conflicting).rows[0].status,"conflict");
    assert.throws(()=>assertFolderContinuityExecutable(project(conflicting),"ep","B"));
    const duplicate=episode([edge,edge]);assert.throws(()=>assertFolderContinuityExecutable(project(duplicate),"ep","B"));
    const orphan=episode([{...edge,to:"C",tailFrame:true}]);assert.equal(folderEpisodeContinuity(orphan).orphaned.length,1);assert.throws(()=>assertFolderContinuityExecutable(project(orphan),"ep","C"));
});

test("explicit native transport allowance is limited to a unique tail-only boundary",()=>{
    const allowTailFrame={allowTailFrame:true};
    const exact=episode([{...edge,tailFrame:true}]);
    assert.doesNotThrow(()=>assertFolderContinuityExecutable(project(exact),"ep","B",allowTailFrame));
    for(const boundaries of [[{...edge,motionContext:true}],[{...edge,videoContinuation:true}],[{...edge,tailFrame:true,motionContext:true}],[{...edge,tailFrame:true},{...edge,tailFrame:true}],[{...edge,to:"C",tailFrame:true}]])
        assert.throws(()=>assertFolderContinuityExecutable(project(episode(boundaries)),"ep",boundaries[0].to,allowTailFrame),/FOLDER_CONTINUITY_REVIEW_REQUIRED/);
});
