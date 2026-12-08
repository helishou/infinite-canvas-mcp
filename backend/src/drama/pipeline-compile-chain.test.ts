/** 新制作台投影链：script 与 assets 阶段都只做 publish→prepare→sync，不走编译门禁。 */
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

test("script 结构投影不走编译门禁：publish + prepare-targets + sync-clips", async () => {
    const f = fixture();
    const rec: Recorder = { calls: [], bodies: [] };
    stub(f.pipeline, rec);
    try {
        await (f.pipeline as any).syncCanvasDirect("ep1");
        const flat = rec.calls.join(" | ");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/publish"), "必须发布源稿");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/prepare-targets"));
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/sync-clips"));
        assert.ok(!flat.includes("/production/compile"), "新制作台不走编译");
        assert.ok(!flat.includes("/production/apply-compilation"), "不应用编译产物");
        assert.ok(rec.bodies.some(body => Array.isArray(body.targets) && body.targets.includes("segment:s1")));
        assert.ok(rec.bodies.some(body => body.allowBlocked === true && body.allowEmptySegment === true), "script 阶段仍只放行资产媒体门禁");
    } finally { f.close(); }
});

test("assets 后只做直接投影：publish + prepare + sync，不走 compile/apply", async () => {
    const f = fixture();
    const rec: Recorder = { calls: [], bodies: [] };
    stub(f.pipeline, rec);
    try {
        await (f.pipeline as any).promoteAssetsStage("ep1", "job-assets");
        const flat = rec.calls.join(" | ");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/publish"), "发布带真图的源稿");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/prepare-targets"));
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/sync-clips"), "最后同步画布");
        assert.ok(!flat.includes("/production/compile"), "新版制作台不走编译");
        assert.ok(!flat.includes("/production/apply-compilation"), "不应用编译产物");
        assert.ok(!flat.includes("/drama/pipeline/assets/restore"), "没有 compile 就不再需要 restore 抵消清图");
        assert.ok(rec.bodies.some(body => body.allowBlocked === true && body.allowEmptySegment === true), "资产缺图不阻断段结构投影");
    } finally { f.close(); }
});

test("编译 blocked 不再阻断 script 投影（新版不依赖编译产物）", async () => {
    const f = fixture();
    const rec: Recorder = { calls: [], bodies: [] };
    stub(f.pipeline, rec, "blocked");
    try {
        await (f.pipeline as any).syncCanvasDirect("ep1");
        const flat = rec.calls.join(" | ");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/publish"), "blocked 编译产物不影响源稿发布");
        assert.ok(flat.includes("POST /drama/episodes/ep1/production/sync-clips"), "blocked 编译产物不阻断段结构投影");
        assert.ok(!flat.includes("/production/compile"), "script 阶段不再触发编译，自然不会被门禁拦住");
    } finally { f.close(); }
});

// 属性：无论编译服务返回什么状态、episode/job 标识怎么变，assets 后投影都不许再碰 compile/apply。
// 这一条锁死本轮事故的根因：漏改的第二处 compile 在资产缺图时把整集判成 ASSETS_COMPILE_FAILED。
function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("PROPERTY: assets 后投影对任意 episode 与编译状态都不触发 compile/apply", async () => {
    const f = fixture();
    const r = rng(0xa55e7);
    const statuses = ["succeeded", "blocked", "failed", "interrupted"] as const;
    try {
        for (let iter = 0; iter < 120; iter += 1) {
            const episodeId = `ep-${iter}-${Math.floor(r() * 1e6)}`;
            const status = statuses[Math.floor(r() * statuses.length)];
            const rec: Recorder = { calls: [], bodies: [] };
            stub(f.pipeline, rec, status);
            await (f.pipeline as any).promoteAssetsStage(episodeId, `job-${iter}`);
            const flat = rec.calls.join(" | ");
            assert.ok(!flat.includes("/production/compile"), `assets 投影触发编译（iter=${iter}, status=${status}）`);
            assert.ok(!flat.includes("/production/apply-compilation"), `assets 投影应用编译产物（iter=${iter}）`);
            assert.ok(!flat.includes("/drama/pipeline/assets/restore"), `assets 投影仍做 restore 抵消（iter=${iter}）`);
            assert.ok(rec.calls.some(call => call.endsWith("/production/sync-clips")), `assets 投影漏掉 sync-clips（iter=${iter}）`);
        }
    } finally { f.close(); }
});
