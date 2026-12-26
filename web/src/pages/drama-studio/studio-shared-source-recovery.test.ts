import test from "node:test";
import assert from "node:assert/strict";
import { sourceOptions, selectedSourceCommand, receiptContainsSource, type SourceCommand } from "./studio-shared-source-recovery";
const op = { type: "create_manual_director_asset", registryKind: "character", assetPlan: { id: "new", asset_name: "同名", kind: "character" }, assetCard: { prompt: "retain" } } as const;
const cmd: SourceCommand = { episodeId: "ep1", operationId: "first", expectedRevision: 5, ops:[op as SourceCommand["ops"][number]] };
const scope = {dramaId:"D",projectId:"P"};
const c = { name:"同名",kind:"character",sourceType:"library",selectable:true,dramaId:"D",sourceProjectId:"P",sourceNodeId:"node",assetId:"asset",identityRevision:0,sourceRevision:82 };
const diagnostic = { code:"CHARACTER_SHARED_SOURCE_AMBIGUOUS",opIndex:0,opType:op.type,resolution:{version:1,action:"retry_create_with_shared_source",allowIndependent:true,committed:false},candidates:[c] };
const options = sourceOptions({diagnostics:[diagnostic]},cmd.ops,scope)!;
test("only an exact, uncommitted and scoped episode-create diagnostic can be recovered", () => {
    assert.equal(options.candidates[0].selectable,true);
    for (const d of [{...diagnostic,opIndex:1},{...diagnostic,opType:"rebind_director_subject"},{...diagnostic,code:"UNKNOWN"},{...diagnostic,resolution:{...diagnostic.resolution,committed:true}}])
        assert.equal(sourceOptions({diagnostics:[d]},cmd.ops,scope),undefined);
    assert.equal(sourceOptions({diagnostics:[diagnostic]},[...cmd.ops,...cmd.ops],scope),undefined);
    assert.equal(sourceOptions({error:"CHARACTER_SHARED_SOURCE_AMBIGUOUS"},cmd.ops,scope),undefined);
});
test("aliases cannot turn unresolved, duplicated, cross-project, cross-drama or stale identities into choices", () => {
    for (const changed of [{sourceType:"projection"}, {kind:"scene"}, {dramaId:"other"}, {sourceProjectId:"other"}, {identityRevision:null}, {sourceNodeId:""}, {selectable:false}]) {
        const next=sourceOptions({diagnostics:[{...diagnostic,candidates:[{...c,...changed}]}]},cmd.ops,scope)!;
        assert.equal(next.candidates[0].selectable,false);
    }
    assert.ok(sourceOptions({diagnostics:[{...diagnostic,candidates:[c,c]}]},cmd.ops,scope)!.candidates.every(x=>!x.selectable));
    assert.throws(()=>selectedSourceCommand(cmd, options,{candidate:{...options.candidates[0],sourceRevision:10}},"second"),/STALE/);
});
test("explicit source preserves original intent, isolated target and revision; choice needs new operation ID", () => {
    const choice = {candidate:options.candidates[0]};
    const next = selectedSourceCommand(cmd,options,choice,"second");
    const sel = next.ops[0] as any;
    assert.deepEqual(sel.sourceSelection,{identityRevision:0,sourceRevision:82});
    assert.deepEqual(sel.assetPlan.sharedSource,{dramaId:"D",sourceProjectId:"P",sourceNodeId:"node",assetId:"asset"});
    assert.deepEqual(sel.assetCard,op.assetCard); assert.equal(next.expectedRevision,5);
    assert.throws(()=>selectedSourceCommand(cmd,options,choice,"first")); assert.equal("sharedSource" in op.assetPlan,false);
    const plan = {...sel.assetPlan,id:"asset"};
    const record=(p:any)=>({episodeId:"ep1",revision:6,draft:{director:{source:{asset_plan:[p]}}}});
    assert.equal(receiptContainsSource(next,record(plan)),true);
    for(const invalid of [record(op.assetPlan),{...record(plan),revision:5},{...record(plan),episodeId:"sibling"},record({...plan,sharedSource:{...plan.sharedSource,assetId:"other"}})])
        assert.equal(receiptContainsSource(next,invalid),false);
});
test("distinct identity requires explicit permission and no canonical source in its receipt",() => {
    assert.throws(()=>selectedSourceCommand(cmd,{...options,allowIndependent:false},{independent:true},"id"));
    const next=selectedSourceCommand(cmd,options,{independent:true},"id");
    assert.equal((next.ops[0] as any).sourceDecision,"create_independent");
    assert.equal(receiptContainsSource(next,{episodeId:"ep1",revision:6,draft:{director:{source:{asset_plan:[op.assetPlan]}}}}),true);
});
