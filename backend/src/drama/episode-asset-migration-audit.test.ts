import test from "node:test";
import assert from "node:assert/strict";
import {BackendDatabase} from "../db.js";
import {ensureProductionCanvas} from "./production-canvas.js";
import {sourceOf} from "../canvas/drama-asset-library.js";
import {auditEpisodeAssetMigration} from "./episode-asset-migration-audit.js";
test("legacy audit confirms exact identity, never merges names, freezes archived/published jobs and writes nothing",t=>{
    const db=new BackendDatabase(":memory:");t.after(()=>db.close());
    db.upsertCanvasFolder({id:"drama",name:"测试剧",isDrama:true,createdAt:"now"});
    const shared=ensureProductionCanvas(db,"shared-assets","drama").project.id;
    db.applyCanvasProjectOperations(shared,undefined,[{type:"add_node",id:"source",nodeType:"character",title:"医生",position:{x:0,y:0},metadata:{characterDescription:"白衣"}}],{runtimeWrite:true});
    const tuple=sourceOf(db.listSharedAssetRecordsForProject(shared).find(a=>sourceOf(a)?.sourceNodeId==="source")!)!;
    let episodeNumber=0; const seed=(id:string,mode:string)=>{
        const canvas="canvas-"+id;
        db.createCanvasProject({id:canvas,nodes:[],connections:[]});
        db.upsertDramaEpisode({id,dramaId:"drama",episodeNumber:++episodeNumber,title:id,synopsis:"",canvasId:canvas});
        const md:any={productionEntity:{ownerKind:"episode",ownerId:id,kind:"character",entityId:"doctor"},characterName:"医生"};
        if(mode==="proof"||mode==="frozen"||mode==="busy")md.sharedAssetReference={...tuple,writeThrough:true};
        const plan:any={id:"local",kind:"character",asset_name:"医生",entity_id:"doctor"};
        db.applyCanvasProjectOperations(canvas,undefined,[{type:"add_node",id:"node",nodeType:"character",title:"医生",metadata:md,position:{x:0,y:0}}],{runtimeWrite:true});
        const draft={director:{source:{asset_plan:[plan],shots:[{id:"shot",characters:["doctor"]}]},shotInputs:{}}};
        db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at,archived_at) VALUES(?,?,?,NULL,0,?,?)")
            .run(id,1,JSON.stringify(draft),"now",mode==="frozen"?"now":null);
        if(mode==="busy")db.createTask("task","canvas-image",{projectId:canvas,nodeId:"node"},{projectId:canvas,nodeId:"node"});
    };
    seed("same-name","name");seed("exact","proof");seed("old","frozen");seed("in-flight","busy");
    const snapshot=()=>JSON.stringify(["episode_productions","canvas_nodes","shared_asset_identities","shared_asset_aliases"].map(table=>db.db.prepare("SELECT * FROM "+table+" ORDER BY rowid").all()));
    const before=snapshot(),result=auditEpisodeAssetMigration(db,"drama");
    const get=(id:string)=>result.episodes.find(e=>e.episodeId===id)!.assets[0];
    assert.equal(get("same-name").status,"identity_review");assert.equal(get("same-name").canonical,undefined);
    assert.equal(get("exact").status,"verified_source_candidate");assert.deepEqual(get("exact").canonical,tuple);
    assert.deepEqual(get("exact").shotIds,["shot"]);
    assert.ok(get("old").blockers.includes("FROZEN_OR_PUBLISHED"));
    assert.ok(get("in-flight").blockers.includes("ACTIVE_WORK"));
    assert.equal(snapshot(),before);
});
