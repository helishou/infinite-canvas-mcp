import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { StudioAssetCoverage, coverageSummary } from "./studio-asset-coverage";
import type { DramaAssetCoverage } from "@/services/backend-api";
const demand = { kind:"character" as const,name:"广播员",shotIds:["s"],visualShotIds:[],voiceShotIds:["s"],requiresImage:false,status:"missing" as const,shared:false };
const counts={character:1,scene:0,prop:0,registered:0,shared:0,unresolved:0};
const base={episodeNumber:1,archived:false,demands:[demand],counts};
const report:DramaAssetCoverage = {dramaId:"drama",episodes:[
    {...base,episodeId:"voice"},
    {...base,episodeId:"missing",episodeNumber:2,demands:[{...demand,kind:"scene",name:"卫生室",requiresImage:true,visualShotIds:["s"],voiceShotIds:[],status:"missing"}]},
    {...base,episodeId:"corrupt",episodeNumber:3,issue:"CORRUPT_DRAFT",demands:[]},
],catalog:[
    {assetId:"one",kind:"character",sourceProjectId:"c",sourceNodeId:"n",sourceRole:"canonical"},
    {assetId:"",kind:"scene",sourceProjectId:"c",sourceNodeId:"m",sourceRole:"unresolved"},
]};
test("coverage retains unchecked episodes and voice-only demands independently from missing images",()=>{
    assert.deepEqual(coverageSummary(report),{checked:2,unchecked:1,unresolved:1,voiceOnly:1,canonical:1,catalogUnverified:1});
});
test("coverage panel reports errors/old data honestly and does not submit on render",()=>{
    const render=(value:DramaAssetCoverage|undefined,failed:boolean,loading=false)=>renderToStaticMarkup(
        <StudioAssetCoverage report={value} loading={loading} failed={failed} onRefresh={()=>assert.fail("read must be explicit")} onSelectEpisode={()=>assert.fail("no auto navigate")}/>);
    assert.match(render(undefined,false,true),/读取中/);
    assert.doesNotMatch(render(undefined,true),/已核查 0/);
    const result=render(report,true);
    assert.match(result,/检查失败，以下为上次结果/);
    assert.match(result,/已核查 2\/3 集/);
    assert.match(result,/待补登记 1/);
});
