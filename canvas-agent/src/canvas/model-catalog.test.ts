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

import { configuredModelCapabilities, normalizeVideoCapabilities, normalizeMaxAudios, isAudioReferenceMode } from "./model-workflow.js";
test("configured capabilities preserve exact identity and unknown fields; do not fabricate engine support", () => {
    const config = { channels: [
        { id: "first", apiKey: "private", models: [{ name: "same", capability: "video", generateAudio: false, maxAudios: 0, videoRatios: ["32:18", "16:9 (wide)"], videoResolutions: [], promptMaxChars: 10000 }] },
        { id: "second", models: [{ name: "same", capability: "video", maxAudios: "2", supportsImages: false, video_ratios: ["9:16"], max_video_seconds: 7.5 }] },
        { id: "third", models: [{ name: "same", capability: "video" }] },
    ] };
    assert.deepEqual(configuredModelCapabilities(config, "first::same"), { generateAudio: false, maxAudios: 0, videoRatios: ["16:9"], videoResolutions: [], promptMaxChars: 10000 });
    assert.deepEqual(configuredModelCapabilities(config, "second::same"), { maxAudios: 2, supportsImages: false, videoRatios: ["9:16"], maxVideoSeconds: 7.5 });
    assert.deepEqual(configuredModelCapabilities(config, "third::same"), {});
    assert.deepEqual(configuredModelCapabilities(config, "missing::same"), {});
    assert.deepEqual(normalizeVideoCapabilities({ videoRatios: ["9".repeat(400) + ":1", "16:9"], videoResolutions: [""] }), { videoRatios: ["16:9"] });
    for (const value of [undefined, null, "", " ", -1, 1.5, false, Infinity]) assert.equal(normalizeMaxAudios(value), undefined);
    assert.equal(normalizeMaxAudios("0"), 0);
    assert.equal(isAudioReferenceMode("REF2VA"), true);
    assert.equal(isAudioReferenceMode("i2v"), false);
});

import { resolveConfiguredModelIdentity } from "./model-workflow.js";
test("execution identity rejects ambiguity and removed inventory, preserves explicit legacy channels", () => {
    const config = { channels: [{ id: "a", models: [{ name: "same" }] }, { id: "b", models: [{ name: "same" }] }, { id: "empty", models: [] }, { id: "legacy" }] };
    assert.deepEqual(resolveConfiguredModelIdentity(config, "same"), { status: "ambiguous", candidates: ["a::same", "b::same"] });
    assert.equal(resolveConfiguredModelIdentity(config, "b::same").status, "resolved");
    assert.equal(resolveConfiguredModelIdentity(config, "empty::same").status, "missing");
    assert.equal(resolveConfiguredModelIdentity(config, "a::removed").status, "missing");
    assert.equal(resolveConfiguredModelIdentity(config, "legacy::same").status, "legacy-unlisted");
    assert.equal(resolveConfiguredModelIdentity(config, "removed::same").status, "missing");
});
