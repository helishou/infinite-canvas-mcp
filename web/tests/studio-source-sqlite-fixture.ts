// Private port and disposable DB owned by studio-script-asset-extraction.mjs --sqlite. No engine or model.
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { createRequire } from "node:module";
import { BackendDatabase } from "../../backend/src/db";
import { BackendEventBus } from "../../backend/src/events";
import { EpisodeProductionService } from "../../backend/src/drama/production";
import { registerDramaProductionRoutes } from "../../backend/src/server/drama-production-routes";
import { directorHash } from "../../backend/src/drama/director";
import { directorModules, directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";

const directory = process.argv[2];
const express = createRequire(new URL("../../backend/package.json", import.meta.url))("express");
const filename = path.join(directory, "runtime.sqlite"), existing = fs.existsSync(filename);
const db = new BackendDatabase(filename);
const service = new EpisodeProductionService(db, new BackendEventBus(), directory, false, () => {});
if (!existing) {
    const now = new Date().toISOString();
    db.upsertCanvasFolder({ id:"demo", name:"Demo", createdAt:now, isDrama:true });
    db.upsertDramaEpisode({ id:"ep1", dramaId:"demo", episodeNumber:1, title:"Episode", synopsis:"" });
    db.createCanvasProject({ id:"canvas1", title:"Episode", connections:[], nodes:[] });
    db.updateDramaEpisode("ep1", { canvasId:"canvas1" });
    const shared = "shared", name = "同名角色", ids = ["asset-a","asset-b"];
    db.createCanvasProject({ id:shared,title:"Shared",connections:[],nodes:ids.map((id, i)=>({
        id:"node-"+id, type:"character", title:name, position:{x:i*300,y:0}, width:240,height:320,
        metadata:{ characterName:name,productionAssetId:id },
    })) });
    for (const id of ids) {
        const nodeId="node-"+id;
        db.upsertAssetRecord({ id,kind:"character",title:name,coverUrl:"",tags:[],folderId:null,dramaId:"demo",data:{},note:null,
            source:"production-shared",createdAt:now,updatedAt:now,metadata:{projectId:shared,nodeId,
                sharedAssetSource:{dramaId:"demo",assetId:id,sourceProjectId:shared,sourceNodeId:nodeId}} });
    }
    const source = { version:2,prompt_assembly:{version:2},fps_num:24,fps_den:1,character_registry:[],
        scene_registry:[{id:"SC",name:"场景"}],script_scenes:[{id:"SC",scene_id:"SC",scene_name:"场景",text:"",beat_ids:[]}],
        subject_registry:[],asset_plan:[],asset_cards:[],utterances:[],shots:[],segments:[],
        ledger:{contract_version:2,facts:[],timelines:[{id:"main"}],initial:[],events:[],requirements:[],coverage:[]} };
    const director=directorProductionSchema.parse({schemaVersion:1,engine:{commit:"a".repeat(40),patchVersion:"fixture",runtimeId:"fixture",version:"4.3.9"},
        source,sourceHash:"b".repeat(64),modules:Object.fromEntries(directorModules.map(m=>[m,{status:"planned",evidence:[],unresolved:[]}])),
        artifacts:[],assets:{},shotInputs:{},boundaries:[],executionAuthorized:false,unresolved:[],workflow:{}});
    director.sourceHash=directorHash(director.source);
    await service.edit("ep1",{operationId:"seed",expectedRevision:service.get("ep1").revision,ops:[{type:"set_director_production",director}]});
    db.db.prepare("UPDATE drama_projects SET shared_asset_canvas_id=? WHERE folder_id=?").run(shared,"demo");
}
const app=express(); app.use(express.json()); registerDramaProductionRoutes(app, service);
const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
process.send?.({url:"http://127.0.0.1:"+server.address().port});
const close=()=>{server.closeAllConnections();server.close(()=>{db.close();process.exit(0);});};
process.once("disconnect",close);
