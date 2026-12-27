/** 剧目级 bible/plan 作业：0 集也能开跑；bible→plan→逐集 script 严格保序；剧目级作业不产生「第?集」汇总。 */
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

function fixture(episodes: Array<Record<string, unknown>>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-bible-plan-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9", resolveTextModel: () => "test-text-model" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    const calls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    (pipeline as any).request = async (method: string, url: string, body?: Record<string, unknown>) => {
        calls.push(`${method} ${url}`);
        if (body) bodies.push(body);
        if (url === "/drama/projects/d1/episodes") return { ok: true, episodes };
        if (url === "/drama/d1/planning") return { ok: true, updatedAt: "2026-01-01", outlineDetail: {} };
        if (url.endsWith("/outline-proposal")) return { ok: true, text: String((body as any)?.step || "") + " 内容" };
        if (url === "/drama/d1/planning/episode-grouping-auto") return { ok: true, episodes: [], planDone: true };
        if (url === "/drama/episodes/ep1") return { ok: true, episode: { id: "ep1", number: 1 } };
        return { ok: true };
    };
    return { dir, store, pipeline, calls, bodies, close: () => { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test("cast_extract：只补后出现且无外貌的设定，已有角色不覆盖", async () => {
    const f = fixture([{ id: "ep1", episodeNumber: 1 }]);
    try {
        (f.pipeline as any).request = async (method: string, url: string, body?: Record<string, unknown>) => {
            if (url === "/drama/episodes/ep1") return { ok: true, episode: { id: "ep1", title: "第1集", synopsis: "场1｜内景·山洞｜夜｜新客｜来人" } };
            if (url === "/drama/episodes/ep1/production") return { ok: true, production: { revision: 3, draft: { director: { source: {
                asset_plan: [{ id: "asset-character-known", asset_name: "旧客", description: "已有外貌" }],
                character_registry: [{ id: "c1", name: "旧客" }],
                shots: [{ speaker: "旧客", scene: "山洞" }, { speaker: "新客", scene: "山洞" }],
            } } } } };
            if (url.includes("asset-coverage?catalogOnly=true")) return { coverage: { catalog: [] } };
            if (url === "/drama/episodes/ep1/production/ops") {
                f.bodies.push(body || {});
                return { ok: true, production: { revision: 4 } };
            }
            return { ok: true };
        };
        (f.pipeline as any).ensureSharedAssetCanvas = async () => "shared";
        (f.pipeline as any).registerNewSharedAsset = async (_drama: string, _episode: string, op: unknown) => op;
        (f.pipeline as any).generateText = async () => JSON.stringify({
            characters: [{ name: "旧客", appearance: "不该覆盖的假外貌", sharedAssetId: null, identityDecision: "new", identityEvidence: "剧本" }, { name: "新客", appearance: "青年侠客，青衣佩剑", sharedAssetId: null, identityDecision: "new", identityEvidence: "剧本" }],
            props: [], scenes: [{ name: "山洞", appearance: "幽深石洞，火把照明", sharedAssetId: null, identityDecision: "new", identityEvidence: "剧本" }],
        });
        const count = await (f.pipeline as any).extractLateAssets("ep1", "d1");
        assert.ok(count >= 1, "至少补一项新设定");
        const ops = f.bodies.flatMap(body => (Array.isArray(body.ops) ? body.ops : [])) as Array<Record<string, any>>;
        assert.ok(!ops.some(op => String(op.assetPlan?.asset_name || "") === "旧客"), "已有角色不得被覆盖");
        assert.ok(ops.some(op => String(op.assetPlan?.asset_name || "") === "新客"), "新角色应建档");
    } finally { f.close(); }
});

test("0 集时只入队 bible；bible→plan→逐集 script 严格保序", async () => {
    const f = fixture([]);
    try {
        await (f.pipeline as any).plan("d1");
        assert.deepEqual(f.store.listJobs("d1").map(j => j.stage), ["bible"], "空剧目先跑 bible，不空转");

        f.store.succeed(f.store.listJobs("d1")[0].id, {});
        await (f.pipeline as any).plan("d1");
        assert.ok(f.store.listJobs("d1").some(j => j.stage === "plan"), "bible 成功后入队 plan");
        assert.ok(!f.store.listJobs("d1").some(j => j.stage === "script"), "plan 未成功前不排逐集作业");

        f.store.succeed(f.store.listJobs("d1").find(j => j.stage === "plan")!.id, {});
        // 同一 store 上把 episodes 换成有一条集，验证逐集分支只在 plan 成功后放行。
        (f.pipeline as any).request = async (method: string, url: string) => {
            if (url === "/drama/projects/d1/episodes") return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1 }] };
            return { ok: true };
        };
        await (f.pipeline as any).plan("d1");
        assert.ok(f.store.listJobs("d1").some(j => j.stage === "script" && j.episode_id === "ep1"), "plan 成功后才排逐集 script");
    } finally { f.close(); }
});

test("bible/plan 通过 HTTP 真路由生成；剧目级作业不产生「第?集」等待汇总", async () => {
    const f = fixture([]);
    try {
        await (f.pipeline as any).plan("d1");
        const bible = f.store.listJobs("d1").find(j => j.stage === "bible")!;
        const bibleResult = await (f.pipeline as any).execute(bible);
        assert.ok(f.calls.some(c => c.includes("/planning/outline-proposal")), "bible 真调 outline-proposal");
        assert.ok(f.calls.some(c => c.startsWith("PATCH /drama/d1/planning")), "bible 真回写 planning");
        const patch = f.bodies.find(body => body.bible !== undefined);
        assert.ok(patch, "PATCH 必须带 bible 专用结构化字段");
        const bibleFields = patch!.bible as Record<string, unknown>;
        assert.ok(typeof bibleFields.baseHash === "string" && bibleFields.baseHash.length > 0, "bible 带 baseHash 防覆盖用户已改策划");
        assert.equal(String(bibleFields.ending || ""), "ending 内容");
        assert.ok(Array.isArray(bibleFields.characters));
        assert.ok(Array.isArray((bibleResult as any).steps));

        f.store.succeed(bible.id, {});
        await (f.pipeline as any).plan("d1");
        const plan = f.store.listJobs("d1").find(j => j.stage === "plan")!;
        const planResult = await (f.pipeline as any).execute(plan);
        assert.ok(f.calls.some(c => c.includes("/planning/episode-grouping-auto")), "plan 真调 episode-grouping-auto");
        assert.equal((planResult as any).planDone, true);

        const status = f.pipeline.status("d1") as Record<string, any>;
        assert.ok(!(status.waitingSummary as Array<Record<string, unknown>>).some(row => String(row.label).includes("第?集")));
    } finally { f.close(); }
});

test("剧目级 plan 过上游闸门：bible 的 NULL 集行与空串同桶，派发 tick 能领取", async () => {
    const f = fixture([]);
    try {
        await (f.pipeline as any).plan("d1");
        f.store.succeed(f.store.listJobs("d1")[0].id, {});
        await (f.pipeline as any).plan("d1");
        const plan = f.store.listJobs("d1").find(j => j.stage === "plan")!;
        assert.equal(plan.episode_id, null, "剧目级作业集行为 NULL");
        const allowed = (f.pipeline as any).jobAllowed(f.store.get("d1"), plan, new Set(), new Set());
        assert.equal(allowed, true, "bible 已成功（NULL 集行），plan 的上游检查必须放行");
        (f.pipeline as any).dispatch(f.store.get("d1"));
        const after = f.store.listJobs("d1").find(j => j.stage === "plan")!;
        assert.notEqual(after.status, "queued", "派发 tick 应领取 plan，而不是永久排队");
        // dispatch 异步发起 execute；等回写落地再关库，否则关闭后的回写触发 unhandledRejection。
        await new Promise(resolve => setTimeout(resolve, 150));
    } finally { f.close(); }
});

test("作品圣经使用已解析的文本模型，并拒绝空结果和超时", async () => {
    const f = fixture([]);
    try {
        for (const problem of ["empty", "timeout"] as const) {
            const observed: string[] = [];
            (f.pipeline as any).request = async (method: string, url: string, body?: Record<string, unknown>) => {
                if (method === "GET") return { outlineDetail: { worldContext: "保留用户手写背景" } };
                observed.push(String(body?.step || method));
                assert.equal(url, "/drama/d1/planning/outline-proposal");
                assert.equal(body?.model, "test-text-model", "传递与启动检查一致的有效模型");
                if (problem === "timeout") throw new DOMException("operation aborted", "AbortError");
                return { text: "• " };
            };
            await assert.rejects((f.pipeline as any).runBible("d1"),
                problem === "empty" ? /作品圣经 · 角色：模型未返回可用内容/ : /作品圣经 · 角色：等待文本模型响应超时/);
            assert.deepEqual(observed, ["characters"], "不回写半成品，不继续跑后续步骤");
        }
    } finally { f.close(); }
});

test("bible 读真实路由的顶层规划字段：四步全已填时零模型调用、零回写", async () => {
    const f = fixture([]);
    try {
        const observed: string[] = [];
        (f.pipeline as any).request = async (method: string, url: string) => {
            if (method === "GET" && url === "/drama/d1/planning") {
                // 真实路由形状：registerDramaPlanningStateRoutes 把字段返回在顶层，不是 planning 嵌套。
                return { ok: true, updatedAt: "2026-01-01", outline: "故事线", topic: { theme: "玄幻" },
                    outlineDetail: { worldContext: "背景", characters: ["古魅娜"], threeActs: ["第一幕"], ending: "留白" } };
            }
            observed.push(`${method} ${url}`);
            return { ok: true };
        };
        const result = await (f.pipeline as any).runBible("d1");
        assert.deepEqual(observed, [], "四步全已填：不得再调 outline-proposal，也不得 PATCH 回写");
        assert.equal((result as any).skippedExisting, true);
        assert.deepEqual((result as any).steps, []);
    } finally { f.close(); }
});
