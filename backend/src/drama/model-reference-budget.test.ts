import assert from "node:assert/strict";
import test from "node:test";
import {createServer} from "node:http";
import {once} from "node:events";
import {lookupReferenceBudget,ordinaryReferenceBudget,fixedImageCapacity,dynamicImageCapacity} from "./model-reference-budget.js";
import type {EngineModelInfo} from "../canvas/engine-client.js";
const descriptor=(images:string[],extra:Partial<EngineModelInfo>={}):EngineModelInfo => ({id:"movie",capability:"video",fields:[],outputNodes:[],runTarget:"local",imageInput:{counts:[],fieldIds:[]},mediaInputs:{images,videos:[],audios:[]},reportedMediaSlots:{images:true,videos:true,audios:true},...extra});
test("capacity distinguishes named finite slots, duplicate slots, arrays and dynamic catalogs",()=>{
    assert.equal(fixedImageCapacity(descriptor(["a","b","c"])),3);
    assert.equal(fixedImageCapacity(descriptor([])),0);
    assert.equal(fixedImageCapacity(descriptor(["same","same"])),undefined);
    assert.equal(fixedImageCapacity(descriptor(["images"],{driver:"tela"})),undefined);
    assert.equal(fixedImageCapacity(descriptor(["a"],{dynamicRouting:true})),undefined);
    assert.equal(fixedImageCapacity(descriptor(["a"],{reportedMediaSlots:undefined})),undefined);
    assert.equal(ordinaryReferenceBudget({model:"m",status:"verified",limit:3},0,true),2);
    assert.equal(ordinaryReferenceBudget({model:"m",status:"verified",limit:0},0,false),0);
    assert.equal(ordinaryReferenceBudget({model:"m",status:"dynamic"},2,true),1);
});
test("read-only discovery uses the selected engine identity and multi-input scenario, no generation requests",async t=>{
    const requests:string[]=[];
    let response:Record<string,unknown>={id:"actual-flow",capability:"video",media_inputs:{images:["i1","i2","i3"]},workflow_revision:"v1:"+"a".repeat(64)};
    let status=200;
    const server=createServer((req,res)=>{requests.push(`${req.method} ${req.url}`);res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(response));});
    server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const config={videoModel:"engine-local::alias",channels:[{id:"engine-local",kind:"api",apiFormat:"openai",baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}`,models:[{name:"alias",engineModel:"real",capability:"video"}]}]};
    assert.deepEqual(await lookupReferenceBudget(config,""),{model:"engine-local::alias",status:"verified",limit:3,workflow:"actual-flow",revision:"v1:"+"a".repeat(64)});
    assert.deepEqual(requests,["GET /v1/models/real?video_workflow_plan=1&reference_count=2"]);
    response={id:"tela",capability:"video",driver:"tela",media_inputs:{images:["images"]}};
    assert.equal((await lookupReferenceBudget(config,"")).status,"unverified");
    status=409;response={error:{message:"dynamic",code:"workflow_revision_unavailable"}};
    assert.equal((await lookupReferenceBudget(config,"")).status,"dynamic");
    status=503;response={error:{message:"offline"}};
    assert.equal((await lookupReferenceBudget(config,"")).status,"unverified");
    assert.ok(requests.every(r=>r.startsWith("GET ")));
});

test("dynamic union requires complete versioned candidate bounds for the same model",()=>{
    const proof={id:"real",requested_model:"real",routing_mode:"llm",workflow_capability_provisional:true,
        omni_reference_budget:{version:1,scope:"enabled_candidates_total_image_upper_bound",status:"verified",max_images:4,
            candidates:[{workflow:"a",status:"verified",max_images:2},{workflow:"b",status:"verified",max_images:4}]}};
    assert.deepEqual(dynamicImageCapacity(proof,"real"),{limit:4,dynamicCandidateCount:2});
    assert.equal(dynamicImageCapacity(proof,"other"),undefined);
    for(const fields of [{max_images:3},{version:2},{status:"unverified"},
        {candidates:[]},{candidates:[{workflow:"tela",status:"unverified",max_images:4}]},
        {candidates:[{workflow:"a",status:"verified",max_images:4},{workflow:"a",status:"verified",max_images:1}]}
    ])assert.equal(dynamicImageCapacity({...proof,omni_reference_budget:{...proof.omni_reference_budget,...fields}},"real"),undefined);
});
