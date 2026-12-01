/** 全自动编译链：script 阶段 compile→apply→publish→prepare→sync；编译 blocked 时不得同步画布。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-compile-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    return { dir, store, pipeline, close: () => { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

type Recorder = { calls: string[]; bodies: Array<Record<string, any>> };

function stub(pipeline: DramaPipeline, rec: Recorder, compileStatus = "succeeded") {
    (pipeline as any).request = async (method: string, url: string, body?: Record<string, any>) => {
        rec.calls.push(`${method} ${url.split("?")[0]}`);
        if (body) rec.bodies.push(body);
        if (url.includes("/production/compilations/")) return { compilation: {
            status: compileStatus, preparedId: "prepared-1", blockingDiagnostic: { message: "编译门禁阻断" },
        } };
        if (url.includes("/production/readiness")) return { targets: [{ id: "segment:s1", kind: "segment", status: "ready" }] };
        if (method === "GET" && url.includes("/production")) return { production: { revision: 7 } };
        return { ok: true };
    };
}

test("script 结构投影走完整 compile/apply，再 publish + prepare-targets + sync-clips", async () => {
    const f = fixture();
    const rec: Recorder = { calls: [], bodies: [] };
    stub(f.pipeline, rec);
    try {
        await (f.pipeline as any).syncCanvasDirect("ep1");
        const flat = rec.calls.join(" | ");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/compile"), "必须真发编译请求");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/apply-compilation"), "必须应用编译产物");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/prepare-targets"));
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/sync-clips"));
        assert.ok(rec.calls.indexOf("POST /drama/episodes/ep1/production/compile") < rec.calls.indexOf("POST /drama/episodes/ep1/production/apply-compilation"));
        assert.ok(rec.bodies.some(body => body.preparedId === "prepared-1"), "apply 必须带 preparedId");
        assert.ok(rec.bodies.some(body => Array.isArray(body.targets) && body.targets.includes("segment:s1")));
        assert.ok(rec.bodies.some(body => body.allowBlocked === true && body.allowEmptySegment === true), "script 阶段仍只放行资产媒体门禁");
    } finally { f.close(); }
});

test("阶段 B：assets 后先 restore，再 compile/apply，最后无放行 sync-clips", async () => {
    const f = fixture();
    const rec: Recorder = { calls: [], bodies: [] };
    stub(f.pipeline, rec);
    try {
        await (f.pipeline as any).promoteAssetsStage("ep1", "job-assets");
        const flat = rec.calls.join(" | ");
        assert.ok(flat.includes("POST /drama/pipeline/assets/restore"), "先 restore 抵消 compile 清图");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/compile"), "再做第二次编译");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/apply-compilation"));
        assert.ok(rec.calls.some(call => call.includes("/sync-clips")), "最后同步画布");
        assert.ok(!rec.bodies.some(body => body.allowBlocked === true), "阶段 B 不再放行资产媒体门禁");
    } finally { f.close(); }
});

test("编译 blocked 抛错且不调用 sync-clips（不绕过门禁投影半成品）", async () => {
    const f = fixture();
    const rec: Recorder = { calls: [], bodies: [] };
    stub(f.pipeline, rec, "blocked");
    try {
        await assert.rejects(() => (f.pipeline as any).syncCanvasDirect("ep1"), /COMPILE_BLOCKED/);
        assert.ok(!rec.calls.some(call => call.includes("/sync-clips")), "blocked 时不投影画布");
    } finally { f.close(); }
});
