import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { CanvasAudioDispatcher } from "./audio-dispatcher.js";
import { CanvasImageDispatcher } from "./image-dispatcher.js";
import { CanvasTextDispatcher } from "./text-dispatcher.js";
import { DirectAudioBackend } from "../engine-contract/direct-audio.js";

function fixture(t: TestContext, type: "audio" | "text" | "image", status: "queued" | "running") {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const model = type === "image" ? "gpt-image-2" : "mock::model";
    const input = { projectId: "p", nodeId: "n", prompt: "fixture", model };
    const task = stores.tasks.create("parent", "canvas-" + type, input, {executor: "direct-" + type});
    stores.tasks.update(task.id, {status});
    db.createCanvasProject({ id: "p", nodes: [{ id: "n", type, metadata: {status: "loading", runtimeTaskId: task.id} }], connections: [] });
    stores.settings.set("ai.config", {channels: [{id:"mock", baseUrl:"http://unused.invalid", apiKey:"fixture", models:[{name:"model"}]}]});
    const metadata = () => (db.getCanvasProject("p")!.nodes as Array<{metadata: Record<string, unknown>}>)[0].metadata;
    const settle = async () => {
        const deadline = Date.now() + 1500;
        while (["running","queued"].includes(stores.tasks.get(task.id)!.status) && Date.now() < deadline) await new Promise(r => setTimeout(r,5));
        return stores.tasks.get(task.id)!;
    };
    return {stores, task: stores.tasks.get(task.id)!, metadata, settle, input};
}

for (const state of ["running","queued"] as const) {
    test("restart text: " + state + " only starts before dispatch", async t => {
        const {stores,task,metadata,settle} = fixture(t,"text",state);
        let calls = 0;
        new CanvasTextDispatcher({url:"http://unused.invalid"} as never,stores,async () => { calls++; return "text"; }).resume(task);
        const end = await settle();
        assert.equal(calls,state === "queued" ? 1 : 0);
        assert.equal(end.status,state === "queued" ? "succeeded" : "failed");
        assert.equal(metadata().runtimeTaskId,undefined);
    });
    test("restart image: " + state + " only starts before dispatch", async t => {
        const {stores,task,metadata,settle} = fixture(t,"image",state);
        let calls = 0;
        const media = [{url:"/media/test",storageKey:"image:test",mimeType:"image/png"}];
        const direct = {supports: () => true, run: (_i:unknown,_h:unknown,id:string) => {
            calls++; stores.tasks.create(id,"image:gpt-image-2",{}, {parentTaskId:task.id});
            return stores.tasks.update(id,{status:"succeeded",result:{images:media}});
        }};
        new CanvasImageDispatcher({url:"http://unused.invalid"} as never,stores,direct as never,{} as never).resume(task);
        const end = await settle();
        assert.equal(calls,state === "queued" ? 1 : 0);
        assert.equal(end.status,state === "queued" ? "succeeded" : "failed");
        assert.equal(metadata().runtimeTaskId,undefined);
    });
    test("restart audio: " + state + " child is never posted twice", async t => {
        const {stores,task,metadata,settle,input} = fixture(t,"audio","running");
        const id = "audio-child-" + task.id;
        stores.tasks.create(id, "direct-audio", input, {parentTaskId:task.id});
        stores.tasks.update(id,{status:state});
        const direct = new DirectAudioBackend(stores.settings,stores.tasks,{
            store: () => ({storageKey:"audio:test",mimeType:"audio/mpeg",bytes:5}), url: () => "/media/a",
        } as never);
        let calls = 0;
        t.mock.method(globalThis,"fetch",async () => { calls++; return new Response(new Uint8Array(5),{headers:{"content-type":"audio/mpeg"}}); });
        new CanvasAudioDispatcher(stores,direct).resume(task);
        direct.resume(id);
        const end = await settle();
        assert.equal(calls,state === "queued" ? 1 : 0);
        assert.equal(end.status,state === "queued" ? "succeeded" : "failed");
        assert.equal(metadata().runtimeTaskId,undefined);
    });
}

test("restart image: completed owned child is replayed without submitting or duplicating the media",async t => {
    const {stores,task,settle,metadata} = fixture(t,"image","running");
    const id = "image-child-" + task.id;
    const stored = stores.media.store(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"), {name:"original.png",mimeType:"image/png",category:"output"});
    const images = [{url:stores.media.url(stored),storageKey:stored.storageKey,mimeType:"image/png"}];
    stores.tasks.create(id,"image:gpt-image-2",{}, {parentTaskId:task.id});
    stores.tasks.update(id,{status:"succeeded",result:{images}});
    let calls = 0;
    const direct = {supports: () => true,run: () => { calls++; throw new Error("POST"); }};
    new CanvasImageDispatcher({url:"http://unused.invalid"} as never,stores,direct as never,{} as never).resume(task);
    const end = await settle();
    assert.equal(calls,0); assert.equal(end.status,"succeeded"); assert.deepEqual(end.result?.media,images);
    assert.equal(metadata().runtimeTaskId,undefined);
});

test("restart API text: fully stored output is recovered even when the channel was removed",async t => {
    const {stores, task, metadata, settle} = fixture(t,"text","running");
    const texts = [{index:0,content:"已落盘结果"}];
    stores.tasks.update(task.id,{result:{texts}});
    stores.settings.set("ai.config",{channels:[]});
    const dispatcher = new CanvasTextDispatcher({} as never,stores,async () => { throw new Error("unexpected POST"); });
    dispatcher.resume(stores.tasks.get(task.id)!);
    assert.deepEqual((await settle()).result?.texts,texts);
    assert.equal(stores.tasks.get(task.id)?.status,"succeeded"); assert.equal(metadata().runtimeTaskId,undefined);
});

test("restart Hermes: queries only the original turn, cannot fall back to fresh generation",async t => {
    const {stores,task,metadata,settle} = fixture(t,"text","running");
    stores.settings.set("ai.config",{channels:[{id:"mock",kind:"hermes",models:[{name:"model",capability:"text"}]}]});
    let args;
    const dispatcher = new CanvasTextDispatcher({} as never,stores);
    dispatcher.setHermesRunner(async request => {args = [request.taskId,request.recoverOnly]; throw new Error("原回合无结果");});
    dispatcher.resume(task);
    assert.equal((await settle()).status,"failed"); assert.deepEqual(args,["parent",true]); assert.equal(metadata().runtimeTaskId,undefined);
});

for (const type of ["image","audio"] as const) {
    test("release stale " + type + " source without changing a rebound target", t => {
        const {stores,input} = fixture(t,type,"running");
        const old = stores.tasks.create("old","canvas-"+type,{...input,sourceNodeId:"s"},{});
        stores.projects.applyOperations("p",Number(stores.projects.get("p")!.revision),[
            {type:"add_node",id:"s",nodeType:"config",metadata:{status:"loading",runtimeTaskId:"old"}},
        ],{runtimeWrite:true});
        const targetBefore = (stores.projects.get("p")!.nodes as any[])[0];
        if (type === "audio") stores.projects.markCanvasAudioTaskFailed(old,{projectId:"p",nodeId:"n"},"interrupted");
        else stores.projects.markCanvasImageTaskFailed(old,{projectId:"p",nodeId:"n"},"interrupted");
        const [target,source] = stores.projects.get("p")!.nodes as any[];
        assert.deepEqual(target,targetBefore); assert.equal(source.metadata.runtimeTaskId,undefined);
    });
}

test("startup selection racing an image callback cannot retire a locally owned live request",async t => {
    const {stores,task,settle} = fixture(t,"image","queued");
    let calls=0;
    const image = new CanvasImageDispatcher({} as never,stores,{
        supports:()=>true, run: (_input:unknown,_hooks:unknown,id:string) => {
            calls++;
            return stores.tasks.create(id,"image:gpt-image-2",{}, {parentTaskId:task.id});
        },
    } as never,{} as never);
    const pending = image.resume(task);
    await new Promise<void>(r=>setImmediate(r));
    image.resume(stores.tasks.get(task.id)!);
    assert.equal(stores.tasks.get(task.id)?.status,"running"); assert.equal(calls,1);
    stores.tasks.update("image-child-"+task.id,{status:"succeeded",result:{images:[{url:"/m",mimeType:"image/png"}]}});
    await pending;
    assert.equal((await settle()).status,"succeeded");
});
