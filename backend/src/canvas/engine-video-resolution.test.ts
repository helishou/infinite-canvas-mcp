import assert from "node:assert/strict";
import test from "node:test";
import type { EngineModelInfo } from "./engine-client.js";
import { nativeV17ModelDetail } from "./engine-video-resolution.fixture.js";
import { nativeH3RequestTier, resolveEngineTierSize } from "./engine-video-resolution.js";

function model(): EngineModelInfo {
    const data = nativeV17ModelDetail();
    return { id: data.id, capability: "video", fields: data.fields as EngineModelInfo["fields"],
        standardParams: data.standard_params, videoSize: data.video_size,
        outputNodes: [], runTarget: "local", imageInput: { counts: [], fieldIds: [] },
        mediaInputs: { images: [], videos: [], audios: [] } };
}

test("native tier discovery fails closed for malformed, duplicated, unavailable and non-video capabilities", () => {
    const info = model(), data = nativeV17ModelDetail().video_size;
    assert.deepEqual(resolveEngineTierSize(info,"900p","32:18")?.nativeH3?.firstPassEstimate, {width:1664,height:928});
    assert.equal(resolveEngineTierSize(info,"900p","16:9",["480p","1080p"]),null);
    assert.equal(resolveEngineTierSize(info,"900p","4:3"),null);
    assert.equal(resolveEngineTierSize({...info,capability:"image"},"900p","16:9"),null);
    const match = data.tiers.find(t=>t.tier==="900p"&&t.aspect_ratio==="16:9")!;
    const invalidContracts = [
        {...data, input:"other"},
        {...data, geometry_field_ids:["megapixels",null]},
        {...data, tiers:[...data.tiers,match]},
        {...data, tiers:[{...match,width:1280}]},
        {...data, tiers:[{...match,estimated_width:0}]},
        {...data, tiers:[{...match,megapixels:NaN}]},
    ];
    for(const videoSize of invalidContracts)
        assert.equal(resolveEngineTierSize({...info,videoSize},"900p","16:9"),null);
    assert.equal(resolveEngineTierSize({...info,videoSize:undefined},"900p","16:9"),null);
    assert.deepEqual(nativeH3RequestTier(info,{width:1600,height:896}),{tier:"900p",aspectRatio:"16:9"});
    assert.equal(nativeH3RequestTier(info,{width:1664,height:928}),null, "estimated render size is not an explicit requested tier");
    assert.equal(nativeH3RequestTier({...info,videoSize:undefined},{width:1600,height:896}),null);
});

test("ordinary mapped dimension pairs and pixel enums need no native metadata",()=>{
    const info=model(), direct={...info,videoSize:undefined,fields:[
        {id:"w",name:"w",type:"number",input:"width",node:"1",role:"width",min:32,max:4096,step:32},
        {id:"h",name:"h",type:"number",input:"height",node:"1",role:"height",min:32,max:4096,step:32},
    ] as EngineModelInfo["fields"]};
    assert.deepEqual(resolveEngineTierSize(direct,"900p","9:16"),{width:896,height:1600});
    assert.deepEqual(resolveEngineTierSize({...direct,fields:[
        {id:"presets",type:"dropdown",input:"size_option",node:"1",name:"size",role:"size_option",options:["1600x896"]},
    ]},"900p","16:9"),{width:1600,height:896,sizeOption:{id:"presets",value:"1600x896"}});
});
