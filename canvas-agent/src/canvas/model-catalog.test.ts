import assert from "node:assert/strict";
import test from "node:test";
import { configuredModelCatalog, decodeChannelModel, encodeChannelModel } from "./model-workflow.js";

test("configured model catalog retains exact channels, suppresses hidden and duplicate options, exposes no credential fields",()=>{
    const config={channels:[
        {id:"a",apiKey:"private",models:[{name:"m",capability:"image"},{name:"m",capability:"image"},{name:"old",capability:"image",hidden:true}]},
        {id:"b",apiKey:"private",models:[{name:"m",capability:"image"},{name:"t",capability:"text"}]},
        {id:"",models:[{name:"wrong"}]},
    ]};
    assert.deepEqual(configuredModelCatalog(config,{capability:"image"}),[
        {id:"a::m",name:"m",capability:"image"},{id:"b::m",name:"m",capability:"image"},
    ]);
    assert.equal(configuredModelCatalog(config,{includeHidden:true}).find(m=>m.id==="a::old")?.hidden,true);
    assert.equal(JSON.stringify(configuredModelCatalog(config)).includes("private"),false);
    assert.deepEqual(decodeChannelModel(encodeChannelModel("b"," m ")),{channelId:"b",model:"m"});
});

import { resolveWorkflowBindingForModel, resolveWorkflowForModel, WORKFLOW_ROUTE_UNSUPPORTED } from "./model-workflow.js";
test("video display and execution honor per-input routes, unsupported and ambiguous missing bindings", () => {
    const config={channels:[{id:"engine",models:[{name:"video",capability:"video",workflowRouting:{text:"text.json",multi:WORKFLOW_ROUTE_UNSUPPORTED},workflowBindings:{single:{provider:"comfyui",workflow:"one.json"},multi:{provider:"comfyui",workflow:"stale.json"}}}]}]};
    for(const [count,workflow] of [[0,"text.json"],[1,"one.json"]] as const){
        const display=resolveWorkflowForModel(config,"engine::video",count);
        const execute=resolveWorkflowBindingForModel(config,"engine::video",count);
        assert.equal(display.ok && display.workflow,workflow);
        assert.deepEqual(execute.ok && execute.binding,{provider:"comfyui",workflow});
    }
    for(const resolve of [resolveWorkflowForModel,resolveWorkflowBindingForModel]){
        const blocked=resolve(config,"engine::video",5);
        assert.equal(!blocked.ok && blocked.reason,"unsupported");
        assert.equal(resolve(config,"missing::z-image",0).ok,false);
    }
    const legacy={channels:[{id:"x",models:[{name:"v",capability:"video",workflowRouting:{text:"one.json"}}]}]};
    assert.equal(resolveWorkflowForModel(legacy,"x::v",4).ok,true);
    const ambiguous={channels:[{id:"x",models:[{name:"v",capability:"video",workflowRouting:{text:"one.json",single:"two.json"}}]}]};
    assert.equal(resolveWorkflowBindingForModel(ambiguous,"x::v",4).ok,false);
});
