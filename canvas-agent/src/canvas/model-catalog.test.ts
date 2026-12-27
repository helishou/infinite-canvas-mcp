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
