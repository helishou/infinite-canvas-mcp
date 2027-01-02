import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import express from "express";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { registerTaskLifecycleHttpRoutes } from "./task-lifecycle-http-routes.js";
import { registerCanvasGenerationRoutes } from "./canvas-generation-routes.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CANVAS_GENERATION_BATCH_PATH, canvasTaskReceiptPath } from "@basketikun/canvas-agent/generation-api";

test("MCP selected batch and Web HTTP share exact command, local receipt and cancellation", async t => {
    const previous = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    const db = new BackendDatabase(":memory:"), stores = createStores(db), events = new BackendEventBus();
    const app = express(); app.use(express.json());
    app.get("/plugins/mcp", (_req,res)=>res.json({ declarations: [] }));
    app.post("/mcp/observability/events", (_req,res)=>res.json({ ok:true }));
    let submissions = 0;
    const calls: any[] = [];
    registerCanvasGenerationRoutes(app, { start: async (command: any, opts: any) => {
        calls.push({ command, targets: opts.h3BatchTargets });
        const id = command.idempotencyKey;
        if (id === "blocked-key") throw Object.assign(new Error("引擎状态未核实"), {
            code: "ENGINE_VIDEO_STATUS_UNVERIFIED",
            diagnostics: [{ nodeId: "a", segmentId: "s1", message: "回捞原任务", code: "ENGINE_VIDEO_STATUS_UNVERIFIED", recoveryTaskId: "original-a" }],
        });
        let task = stores.tasks.get(id);
        if (!task) {
            submissions++;
            task = stores.tasks.create(id, "canvas-h3-run", { ...command, runPlan: {
                plans: opts.h3BatchTargets, dispatchOutcomes: opts.h3BatchTargets.map((target: any) => ({ ...target, status: "scheduled" })),
            } }, {});
        }
        return { taskId: id, task, executor: "h3" };
    } } as never);
    registerTaskLifecycleHttpRoutes(app, { db, stores, events, deps: {
        cancelTask: task => stores.tasks.cancel(task.id), reclaimTask: async task => task,
        retryTask: async task => stores.tasks.create("retry-" + task.id, task.kind, task.input, task.params),
    } });
    const server = app.listen(0, "127.0.0.1"); await once(server,"listening");
    const url = "http://127.0.0.1:" + (server.address() as any).port;
    const routes = registerBackendMcpHttpRoutes(app, { url, token:"fixture", port:0, origins:[] });
    const client = new Client({name:"generation-shared",version:"1"});
    t.after(async()=>{await client.close();await routes.closeAll();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));db.close();if(previous===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=previous;});
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp")));
    const call = async (name:string,args:Record<string,unknown>) => {
        const result = await client.callTool({ name, arguments:args });
        assert.notEqual(result.isError,true,JSON.stringify(result.content)); return JSON.parse(String((result.content as any[])[0].text));
    };
    const body = { command: { mode:"video",operation:"h3-run",projectId:"p",idempotencyKey:"batch-key",params:{seed:12345,width:1920,height:1088,steps:8} }, targets:[{nodeId:"a",segmentId:"s1"},{nodeId:"b",segmentId:"s2"}] };
    // The Web client's startCanvasGenerationBatch explicitly marks saved H3
    // inputs, just as BackendClient does for MCP. Test the actual wire intent,
    // not an artificial unmarked HTTP request that must remain distinct.
    const webBody = { ...body, command: { ...body.command, manualSavedInput: true } };
    const web = await fetch(url+CANVAS_GENERATION_BATCH_PATH,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(webBody)});
    assert.equal(web.status,201); const receipt=await web.json();
    const mcp = await call("canvas_generate_video_batch",body);
    assert.deepEqual(mcp.tasks,receipt.tasks);
    assert.deepEqual(calls[0],calls[1]); assert.equal(calls[0].command.manualSavedInput,true); assert.equal(submissions,1);
    const rejectedBody = { ...body, command: { ...body.command, idempotencyKey: "blocked-key" } };
    const rejectedWeb = await fetch(url+CANVAS_GENERATION_BATCH_PATH,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...rejectedBody,command:{...rejectedBody.command,manualSavedInput:true}})});
    assert.equal(rejectedWeb.status,400);
    const rejectedMcp = await call("canvas_generate_video_batch",rejectedBody);
    const { traceId: _trace, ...rejectedReceipt } = rejectedMcp;
    assert.deepEqual(rejectedReceipt,await rejectedWeb.json());
    assert.equal(rejectedMcp.failures[0].taskId,"original-a");
    assert.equal(rejectedMcp.failures[1].taskId,undefined);
    assert.equal(submissions,1);
    for(let index=0;index<7;index++) stores.tasks.create("exact-"+index,"canvas-video",{projectId:"another"}, {});
    const ids=["batch-key",...Array.from({length:7},(_,i)=>"exact-"+i)];
    const read=await call("canvas_task_status",{taskIds:ids,projectId:"wrong",nodeId:"wrong"});
    assert.equal(read.tasks.length,8);assert.deepEqual(read.missingTaskIds,[]);
    const old=await call("comfyui_cancel_task",{taskId:"batch-key"});
    assert.equal(old.status,"cancelled");
    const saved=await (await fetch(url+canvasTaskReceiptPath("batch-key"))).json();
    assert.equal(saved.task.status,"cancelled"); assert.equal(saved.preview,undefined);
    const recovered=await call("canvas_task_reclaim",{taskId:"batch-key"});assert.equal(recovered.task.taskId,"batch-key");
    stores.tasks.update("exact-0",{status:"failed"});
    const retry=await call("canvas_task_retry",{taskId:"exact-0"});assert.equal(retry.task.taskId,"retry-exact-0");
    assert.equal(submissions,1);
});
