/**
 * 级联重拆镜单测（按章编辑原文 → 确定保存并重新改编）：
 * - runScript 在已有 shots 的分集上不再跳过拆镜，而是清旧镜 + 按新稿重拆，shots/segments 数量与内容都变；
 * - 清旧与写新在同一个 productionOps 批次（整批原子），任一步失败都不进入 promote，杜绝半写；
 * - syncCanvasDirect 走新版发布→准备节点→sync-clips（不走编译门禁），画布 H3 segments 同步到新 Clip；
 * - rescript 先仅登记候选，保留旧作业；成功同步后原子失效下游作业；指令/模型/设置真透传。
 * 用本地 HTTP 服务替身只隔离网络边界；DramaPipeline、planChapterStoryboard、toSceneStoryboardOps、
 * promoteToCanvas、PipelineStore 都是真实代码路径。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";
import { executeClaim } from "./pipeline/execution.js";
import { replaceDirectorSceneStoryboard } from "./scene-storyboard.js";
import { productionOperationContract } from "@basketikun/canvas-agent/drama/production-validation";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

const EP = "ep-rescript";
const DRAMA = "d-rescript";
const ENV = "ENV-SHRINE";
const OLD_SHOT = "OLD-SHOT-1";
const OLD_SEG = "OLD-SEG-1";

const NEW_DEMAND = JSON.stringify({
    demand: "【场景：山神庙】\n【时间：夜】\n【镜头 1】新稿镜头甲。\n【镜头 2】新稿镜头乙。\n【镜头 3】新稿镜头丙。",
    scenes: [{
        sceneKey: "s1", environmentId: ENV, sceneName: "山神庙",
        beats: [
            { title: "新镜甲", visual: "新稿镜头甲：刀客推门而入。", seconds: 6, character_ids: ["CHAR-DAOKE"], prop_ids: ["PROP-DAO"], scene_id: ENV },
            { title: "新镜乙", visual: "新稿镜头乙：少年抬起头。", seconds: 6, character_ids: ["CHAR-SHAONIAN", "CHAR-DAOKE", "CHAR-DAOKE", "CHAR-FAKE"], prop_ids: ["PROP-DAO", "PROP-FAKE"], scene_id: "ENV-FAKE" },
            { title: "新镜丙", visual: "新稿镜头丙：雨停月出。", seconds: 6, character_ids: ["CHAR-FAKE"], prop_ids: [], scene_id: ENV },
        ],
    }],
});

type Fixture = {
    p: DramaPipeline;
    store: PipelineStore;
    state: {
        proposalBodies: Array<Record<string, unknown>>;
        episodePatches: Array<Record<string, unknown>>;
        opsBatches: Array<Array<Record<string, any>>>;
        promoteCalls: string[];
        generationPrompts: string[];
        chapterRequests: number;
        failOps: boolean;
        failCanvasEnsure: boolean;
        canvasEnsureCalls: number;
        production: any;
    };
    close: () => Promise<void>;
};

async function fixture(options?: { emptyChapters?: boolean; failChapters?: boolean; flakyChapters?: number; badStoryboard?: boolean; repairableStoryboard?: boolean; missingDemand?: boolean; holdProposal?: Promise<void>; proposalEntered?: () => void; extraEpisodes?: string[]; emptyCharacterRegistry?: boolean; siblingProduction?: any; ownedSource?: string; sourceScopedReply?: string; auditReply?: string }): Promise<Fixture> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-rescript-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE runtime_settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)");
    raw.close();
    const store = new PipelineStore(file);

    const state: Fixture["state"] = {
        proposalBodies: [], episodePatches: [], opsBatches: [], promoteCalls: [], generationPrompts: [], chapterRequests: 0,
        failOps: false, failCanvasEnsure: false, canvasEnsureCalls: 0,
        production: {
            revision: 3,
            draft: {
                director: {
                    schemaVersion: 1,
                    engine: { provider: "test", model: "test" },
                    sourceHash: "old-hash",
                    modules: {},
                    artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
                    source: {
                        fps_num: 24, fps_den: 1,
                        scene_registry: [{ id: ENV, name: "山神庙" }],
                        character_registry: [
                            { id: "CHAR-DAOKE", name: "刀客" },
                            { id: "CHAR-SHAONIAN", name: "少年" },
                        ],
                        asset_cards: [
                            { id: "PROP-DAO", asset_kind: "prop", prompt: "长刀" },
                        ],
                        shots: [{ id: OLD_SHOT, scene_id: ENV, source_scene_id: ENV, timeline_id: "main", story_order: 0, title: "旧镜", visual: "旧稿镜头：雪夜街道。", duration_frames: 240, camera: { framing: "WS", movement: "static", editorial_reason: "旧" } }],
                        segments: [{ id: OLD_SEG, shot_ids: [OLD_SHOT], mode: "auto" }],
                    },
                },
            },
        },
    };
    if (options?.emptyCharacterRegistry) {
        state.production.draft.director.source.character_registry = [];
        state.production.draft.director.source.asset_plan = [
            { id: "PROP-DAO", kind: "prop", asset_name: "长刀" },
        ];
    }

    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", async () => {
            const url = String(req.url || "").split("?")[0];
            const body = Buffer.concat(chunks).toString("utf8");
            res.setHeader("Content-Type", "application/json");
            const send = (data: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify(data)); };

            if (req.method === "GET" && url === `/drama/episodes/${EP}`) {
                return send({ ok: true, episode: { id: EP, dramaId: DRAMA, title: "第1集" }, canvas: { id: "canvas-rescript", nodes: [] } });
            }
            if (req.method === "GET" && url === `/drama/${DRAMA}/stage`) return send({ ok: true, states: {} });
            if (req.method === "GET" && url === `/drama/projects/${DRAMA}/episodes`) return send({ ok: true, episodes: [
                { id: EP, episodeNumber: 1 },
                ...(options?.extraEpisodes || []).map((id, index) => ({ id, episodeNumber: index + 2 })),
            ] });
            if (req.method === "POST" && url === `/drama/episodes/${EP}/script-proposal`) {
                state.proposalBodies.push(JSON.parse(body || "{}"));
                options?.proposalEntered?.();
                if (options?.holdProposal) await options.holdProposal;
                return send({ ok: true, model: "plan-actual", qualifiedModel: "mock::plan-actual", text: "【场景：山神庙】\n新稿分场正文：刀客推门、少年抬头、雨停月出。", synopsis: "新稿梗概" });
            }
            if (req.method === "GET" && url === `/drama/episodes/${EP}/chapters`) {
                state.chapterRequests++;
                if (options?.failChapters || (options?.flakyChapters && state.chapterRequests <= options.flakyChapters)) {
                    return send({ ok: false, error: "BACKEND_RELOADING" }, 503);
                }
                if (options?.emptyChapters) return send({ ok: true, chapters: [] });
                return send({ ok: true, chapters: [{ id: options?.ownedSource ? `episode-source:${EP}` : "chapter", body: options?.ownedSource || "刀客推门而入。少年抬起头。雨停月出。" }] });
            }
            if (req.method === "GET" && url === `/drama/${DRAMA}/planning`) {
                // 老剧目整份原文：绝不能成为拆镜输入，否则每集都拿全书、镜头跨集重复。
                return send({ ok: true, sourceScript: "全书独有剧情：皇宫大火、边关雪战、深海沉船。" });
            }
            if (req.method === "PATCH" && url === `/drama/episodes/${EP}`) {
                state.episodePatches.push(JSON.parse(body || "{}"));
                return send({ ok: true, episode: { id: EP } });
            }
            if (req.method === "GET" && url === `/drama/episodes/${EP}/production/shared-reference-media`) return send({ok:true,media:(state.production.draft.director.source.asset_plan || []).filter((plan:any)=>plan.sharedSource).map((plan:any)=>({assetId:plan.id,storageKey:"",status:"resolved"}))});
            if (req.method === "GET" && url === "/canvas/projects/canvas-rescript") return send({ok:true,project:{id:"canvas-rescript",nodes:[]}});
            if (req.method === "GET" && url === `/drama/episodes/${EP}/production`) return send({ ok: true, production: state.production });
            if (req.method === "GET" && url.endsWith("/production") && options?.siblingProduction) {
                return send({ ok: true, production: options.siblingProduction });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/production/ops`) {
                const parsed = JSON.parse(body || "{}");
                const ops = (parsed.ops || []) as Array<Record<string, any>>;
                state.opsBatches.push(ops);
                if (state.failOps) return send({ ok: false, error: "INVALID_OPERATION: 模拟写稿失败" }, 400);
                for (const op of ops) {
                    if (op.type === "create_manual_director_asset") {
                        const source=state.production.draft.director.source;
                        (source.asset_plan ||= []).push(op.assetPlan);
                        (source.asset_cards ||= []).push(op.assetCard);
                        if (op.registryEntity && !op.attachExistingEntity)
                            (source[op.registryKind === "scene" ? "scene_registry" : "character_registry"] ||= []).push(op.registryEntity);
                    }
                    if (op.type === "set_director_production") state.production.draft.director = structuredClone(op.director);
                    if (op.type === "replace_director_scene_storyboard") {
                        const source = state.production.draft.director.source;
                        source.shots = (op.shots as any[]).map((shot) => ({ ...shot }));
                        source.segments = (op.segments as any[]).map((seg) => ({ ...seg }));
                    }
                }
                state.production = { ...state.production, revision: state.production.revision + 1 };
                return send({ ok: true, production: state.production });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/production/publish`) {
                state.promoteCalls.push("publish"); return send({ ok: true, publishedVersion: 1 });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/production/compile`) {
                state.promoteCalls.push("compile"); return send({ ok: true, compilation: { operationId: "compile-1" } });
            }
            if (req.method === "GET" && url.startsWith(`/drama/episodes/${EP}/production/compilations/`)) {
                return send({ ok: true, compilation: { status: "succeeded", nextAction: { input: { preparedId: "prepared-1" } } } });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/production/apply-compilation`) {
                state.promoteCalls.push("apply"); return send({ ok: true });
            }
            if (req.method === "GET" && url === `/drama/episodes/${EP}/production/readiness`) {
                const targets = (state.production.draft.director.source.segments || []).map((seg: any) => ({ kind: "segment", id: String(seg.id), status: "ready" }));
                return send({ ok: true, readiness: { targets } });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/production/prepare-targets`) {
                const parsed = JSON.parse(body || "{}");
                state.promoteCalls.push(`prepare:${(parsed.targets || []).join(",")}`); return send({ ok: true });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/canvas/ensure`) {
                state.canvasEnsureCalls++;
                state.promoteCalls.push("canvas-ensure");
                if (state.failCanvasEnsure) return send({ ok: false, error: "画布准备失败" }, 409);
                return send({ ok: true, projectId: "canvas-rescript" });
            }
            if (req.method === "POST" && url === `/drama/episodes/${EP}/production/sync-clips`) {
                const parsed = JSON.parse(body || "{}");
                state.promoteCalls.push(parsed.allowBlocked ? "sync:allowBlocked" : "sync"); return send({ ok: true });
            }
            if (req.method === "POST" && url === "/canvas/generation") {
                const parsed = JSON.parse(body || "{}");
                state.generationPrompts.push(String(parsed.prompt || ""));
                return send({ ok: true, taskId: `task-storyboard-${state.generationPrompts.length}`, task: { model: "actual-split-model" } });
            }
            if (req.method === "GET" && url.startsWith("/tasks/task-storyboard-")) {
                const promptIndex = Number(url.split("-").at(-1)) - 1;
                const content = (state.generationPrompts[promptIndex]?.includes("【独立原文语义核对】") ? options?.auditReply : undefined) || options?.sourceScopedReply || (options?.badStoryboard
                    ? "场1｜外景｜夜｜没有 JSON 回包，只有分场正文段落。"
                    : options?.repairableStoryboard && url === "/tasks/task-storyboard-1"
                        ? NEW_DEMAND.replace('"demand":', 'demand:')
                        : options?.missingDemand ? NEW_DEMAND.replace('"demand":', '"unused_demand":') : NEW_DEMAND);
                return send({ ok: true, task: { status: "succeeded", result: { texts: [{ content }] } } });
            }
            return send({ ok: false, error: `unexpected ${req.method} ${url}` }, 404);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const p = new DramaPipeline({ store, token: "t", baseUrl: `http://127.0.0.1:${port}`, resolveTextModel: () => "test-text-model" });
    // 单测只验作业重置与指令透传，不让 wake 起的调度循环真的去 claim/execute（否则会干扰计数）。
    (p as any).wake = () => {};

    return {
        p, store, state,
        close: async () => {
            p.stop();
            store.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

test("逐字分镜拒绝改词，保留指定时长，不再请求模型重写", async () => {
    const f = await fixture({ badStoryboard: true });
    try {
        const beat = { title: "月出", action: "少年抬头望月", camera: "慢推", shotSize: "MS", seconds: 12,
            speaker: "先生", dialogue: "月亮出来了。", character_ids: [], prop_ids: [], videoPrompt: "抬头后停住。" };
        const options = { authoredStoryboard: { chapterId: "chapter", synopsis: "月出", demand: "门前", scenes: [{ sceneName: "门前", beats: [beat] }] } };
        await assert.rejects(() => (f.p as any).runScript(EP, DRAMA, { options }), /未按原文/);
        assert.equal(f.state.episodePatches.length, 0);
        beat.dialogue = "雨停月出。";
        await (f.p as any).runScript(EP, DRAMA, { options });
        const shot = f.state.opsBatches[0][1].shots[0];
        assert.equal(shot.duration_frames, 12 * 24);
        assert.deepEqual(shot.dialogues, [{ speaker: "先生", text: "雨停月出。" }]);
        assert.equal(f.state.generationPrompts.length, 0);
    } finally { await f.close(); }
});

test("已有镜头时分集仍重拆：清旧镜 + 新 shots/segments 数量与内容都变，并指令透传", async () => {
    const f = await fixture();
    try {
        f.state.production.draft.storyBeats = { hook: "原生开场：山门落锁", cliffhanger: "" };
        Object.assign(f.state.production.draft.director.source, { hook: "已替换的旧开场", cliffhanger: "已清空的旧悬念" });
        const result = await (f.p as any).runScript(EP, DRAMA, { instruction: "按新原文改编", model: "plan-model-x" });
        assert.match(f.state.generationPrompts.join("\n"), /原生开场：山门落锁/);
        assert.doesNotMatch(f.state.generationPrompts.join("\n"), /已替换的旧开场|已清空的旧悬念/);
        // 1) 不再 skipped：返回的是新拆镜数量（3 镜 / 多段），不是旧镜数量。
        assert.equal(result.skipped, undefined);
        assert.equal(result.shots, 3);
        assert.ok(result.segments >= 2, "新稿段数与原 1 段不同，证明绕开了 Clip ID 集合约束");
        // 2) synopsis=proposal.synopsis，fullPlot=分场正文（不是只写 synopsis）。
        assert.equal(f.state.episodePatches.length, 1);
        assert.equal(f.state.episodePatches[0].synopsis, "新稿梗概");
        assert.equal(String(f.state.episodePatches[0].fullPlot).includes("新稿分场正文"), true);
        // 3) 指令透传进 script-proposal。
        assert.ok(String(f.state.proposalBodies[0].instruction).includes("按新原文改编"));
        assert.equal(f.state.proposalBodies[0].model, "plan-model-x");
        // 4) 写稿批次第一个 op 是清空旧镜，随后才是 replace；同一批次原子。
        const batch = f.state.opsBatches[0];
        assert.equal(batch[0].type, "set_director_production");
        assert.deepEqual(batch[0].director.source.shots, []);
        assert.deepEqual(batch[0].director.source.segments, []);
        // 影策 episodeRewind 等价：本集显式 generation 标记，禁止旧绑定复活，前端从 video 退回 script。
        const rewind = (batch[0].director.workflow as Record<string, unknown> | undefined)?.pipelineRewind as Record<string, unknown> | undefined;
        assert.equal(rewind?.episodeId, EP);
        assert.ok(String(rewind?.generation || "").length > 0, "每次重新分镜带新 generation");
        assert.equal(batch[1].type, "replace_director_scene_storyboard");
        const newShots = batch[1].shots as Array<Record<string, unknown>>;
        assert.equal(newShots.length, 3);
        assert.ok(newShots.every((shot) => String(shot.id) !== OLD_SHOT), "旧镜 ID 不再复用");
        assert.ok(newShots.some((shot) => String(shot.visual).includes("新稿镜头甲")), "新镜内容来自新稿");
        assert.notEqual((batch[1].segments as Array<Record<string, unknown>>)[0].id, OLD_SEG, "新 Clip ID，段数可与旧的不同");
        // 5) 新制作台不走编译门禁：发布 + 带 allowBlocked 的 sync-clips 直接同步段结构。
        assert.equal(f.state.canvasEnsureCalls, 1, "改编拆镜在 sync-clips 前先确保画布已建并绑定");
        assert.equal(f.state.promoteCalls[0], "canvas-ensure", "画布准备必须早于 publish/sync-clips");
        assert.ok(f.state.promoteCalls.includes("publish"));
        assert.ok(f.state.promoteCalls.includes("sync:allowBlocked"));
        assert.ok(!f.state.promoteCalls.includes("compile"), "不再调用编译");
        assert.ok(!f.state.promoteCalls.includes("apply"), "不再应用编译产物");
    } finally { await f.close(); }
});

test("画布准备失败时不进入发布/同步：不会在缺画布的情况下调用 sync-clips", async () => {
    const f = await fixture();
    try {
        f.state.failCanvasEnsure = true;
        await assert.rejects(() => (f.p as any).runScript(EP, DRAMA, {}), /画布准备失败/);
        assert.equal(f.state.canvasEnsureCalls, 1);
        assert.equal(f.state.promoteCalls.length, 1, "只调用画布准备，publish/sync 都不应执行");
        assert.ok(!f.state.promoteCalls.includes("sync:allowBlocked"));
    } finally { await f.close(); }
});

test("拆镜模型回包不是结构化 JSON 时拒绝写稿，绝不把场次当镜头写进正式制作稿", async () => {
    const f = await fixture({ badStoryboard: true });
    try {
        await assert.rejects(() => (f.p as any).runScript(EP, DRAMA, {}), /STORYBOARD_DEMAND_INVALID|CHAPTER_DEMAND_JSON/);
        assert.equal(f.state.opsBatches.length, 0, "解析失败不能写入任何 director ops");
        assert.equal(f.state.production.draft.director.source.shots[0].id, OLD_SHOT, "旧镜头保持不变，不被节拍占位覆盖");
        assert.ok(!f.state.promoteCalls.some(call => call.startsWith("sync")), "不进入发布/同步链");
    } finally { await f.close(); }
});

test("运行中的分场、拆镜修复分别显示实际模型、独立标识；格式修复最多一次且不重跑分场", async () => {
    let release!: () => void, enter!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const f = await fixture({ repairableStoryboard: true, holdProposal: hold, proposalEntered: enter });
    try {
        await f.p.rescript(EP, { model: "plan-request" });
        const jobId = `${DRAMA}:${EP}:script`, claim = f.store.claimById(jobId)!;
        const execution = (f.p as any).execute(claim);
        await entered;
        const during = (f.p.status(DRAMA).jobs as any[]).find(j => j.id === jobId);
        assert.equal(during.scriptExecution.phase, "proposal");
        assert.equal(during.scriptExecution.model, "plan-request");
        assert.equal(during.scriptExecution.modelConfirmed, false);
        assert.equal(during.scriptExecution.operationId, f.state.proposalBodies[0].operationId);
        assert.equal(during.runtimeTaskId, null, "分场请求标识不得冒充引擎任务");
        f.store.recordScriptProposalProvider(DRAMA, EP, String(f.state.proposalBodies[0].operationId), "mock::plan-actual");
        const live = (f.p.status(DRAMA).jobs as any[]).find(j => j.id === jobId);
        assert.equal(live.scriptExecution.model, "mock::plan-actual");
        assert.equal(live.scriptExecution.modelConfirmed, true);
        release();
        const result = await execution;
        assert.equal(result.shots, 3);
        assert.equal(f.state.proposalBodies.length, 1);
        assert.equal(f.state.generationPrompts.length, 2);
        assert.match(f.state.generationPrompts[1], /JSON 格式修复器/);
        assert.ok(f.state.generationPrompts[1].includes(NEW_DEMAND.replace('"demand":', 'demand:')));
        assert.equal(f.state.opsBatches.length, 1);
        const end = (f.p.status(DRAMA).jobs as any[]).find(j => j.id === jobId);
        assert.equal(end.scriptExecution.phase, "repair");
        assert.equal(end.scriptExecution.model, "actual-split-model");
        assert.equal(end.scriptExecution.taskId, "task-storyboard-2");
        assert.equal(end.runtimeTaskId, "task-storyboard-2");
        assert.equal(f.store.recordScriptExecution({ ...claim, attempt: claim.attempt + 1 }, { phase:"proposal", model:"stale" }), false);
    } finally { release(); await f.close(); }
});

test("只缺展示需求正文时本地补齐，不发送第二次模型请求", async () => {
    const f = await fixture({ missingDemand: true });
    try {
        const result = await (f.p as any).runScript(EP, DRAMA, {});
        assert.equal(result.shots, 3);
        assert.equal(f.state.proposalBodies.length, 1);
        assert.equal(f.state.generationPrompts.length, 1);
        assert.equal(f.state.opsBatches.length, 1);
    } finally { await f.close(); }
});

test("无真实镜头结构的失败不触发格式修复或整集自动重试", async () => {
    const f = await fixture({ badStoryboard: true });
    try {
        await f.p.rescript(EP, {});
        const id = `${DRAMA}:${EP}:script`;
        const job = f.store.claimById(id)!;
        let nextRetry: number | undefined;
        await executeClaim(job, { store: f.store, execute: () => (f.p as any).execute(job), ownsClaim: () => true,
            afterCommit: value => { nextRetry = value; } });
        assert.equal(f.store.job(id)?.status, "failed");
        assert.match(String(f.store.job(id)?.error), /STORYBOARD_DEMAND_INVALID/);
        assert.equal(nextRetry, undefined);
        assert.equal(f.state.proposalBodies.length, 1);
        assert.equal(f.state.generationPrompts.length, 1);
        assert.equal(f.state.opsBatches.length, 0);
    } finally { await f.close(); }
});

test("写稿失败时不进入画布同步链：清旧与写新在同一批次，失败整批回滚不会半写", async () => {
    const f = await fixture();
    try {
        f.state.failOps = true;
        await assert.rejects(() => (f.p as any).runScript(EP, DRAMA, {}), /INVALID_OPERATION|模拟写稿失败|HTTP 400/);
        assert.equal(f.state.opsBatches.length, 1, "只有一次原子写稿请求");
        const batch = f.state.opsBatches[0];
        assert.equal(batch[0].type, "set_director_production");
        assert.equal(batch[1].type, "replace_director_scene_storyboard", "清与写同批，后端整批原子");
        assert.equal(f.state.promoteCalls.length, 0, "写稿失败后不发布/编译/同步画布");
    } finally { await f.close(); }
});

test("rescript 只登记 script，候选期间下游原作业与回执不变；成功拆镜后才原子重置", async () => {
    const f = await fixture();
    try {
        const stages = ["script", "assets", "prompts", "video", "render"];
        const id = (stage: string) => `${DRAMA}:${EP}:${stage}`;
        for (const stage of stages) {
            f.store.enqueue({ id: id(stage), dramaId: DRAMA, episodeId: EP, kind: stage, stage, dedupeKey: id(stage), payload: { episodeId: EP } });
            f.store.succeed(id(stage), { stage, archived: true });
        }
        const oldSegment = id("segment_video:old");
        f.store.enqueue({ id: oldSegment, dramaId: DRAMA, episodeId: EP, kind: "segment_video", stage: "segment_video",
            dedupeKey: oldSegment, payload: { episodeId: EP, segmentId: OLD_SEG } });
        f.store.succeed(oldSegment, { storageKey: "video:old" });
        const downstream = f.store.listJobs(DRAMA).filter(row => row.id !== id("script"));
        const beforeWrongOwner = f.store.listJobs(DRAMA);
        await assert.rejects(() => f.p.rescript(EP, { expectedDramaId: "another-drama" }), /EPISODE_DRAMA_MISMATCH/);
        assert.deepEqual(f.store.listJobs(DRAMA), beforeWrongOwner);
        const first = await f.p.rescript(EP, { instruction: "写作技能要点", model: "plan-model-x" });
        assert.equal(first.resetJobs, 1);
        assert.deepEqual(f.store.listJobs(DRAMA).filter(row => row.id !== id("script")), downstream,
            "候选生成期间绝不先清任务或旧段");
        const scriptJob = f.store.job(id("script"))!;
        const payload = f.store.jobPayload(scriptJob);
        assert.equal(payload.instruction, "写作技能要点");
        assert.equal(payload.model, "plan-model-x");
        assert.equal(scriptJob.status, "queued");
        assert.equal(scriptJob.attempt, 0);
        assert.deepEqual(JSON.parse(scriptJob.attempts_json), []);
        await f.p.rescript(EP, { instruction: "写作技能要点", model: "plan-model-x" });
        assert.deepEqual(f.store.job(id("script")), scriptJob, "相同未领取请求幂等，不重复建作业");
        await f.p.rescript(EP, { instruction: "修改后的指令" });
        const replacement = f.store.job(id("script"))!;
        assert.notEqual(f.store.jobPayload(replacement).manualRescriptId, payload.manualRescriptId, "未领取旧请求可更新但有新代次");
        assert.equal(f.store.jobPayload(replacement).model, undefined, "不沿用旧请求的模型选项");
        assert.equal(f.store.claimById(scriptJob.id, scriptJob), undefined, "旧快照不能领取新版候选");
        const claim = f.store.claimById(scriptJob.id, replacement)!;
        await assert.rejects(() => f.p.rescript(EP, { instruction: "运行时新请求" }), /RESCRIPT_PENDING/);
        await executeClaim(claim, { store: f.store, execute: () => (f.p as any).execute(claim), ownsClaim: () => true, afterCommit: () => {} });
        assert.equal(f.store.job(id("script"))?.status, "succeeded");
        assert.ok(f.state.promoteCalls.includes("sync:allowBlocked"));
        assert.equal(f.store.job(oldSegment), undefined, "真实拆镜成功后旧段任务失效");
        assert.ok(stages.slice(1).every(stage => f.store.job(id(stage))?.status === "queued"
            && f.store.job(id(stage))?.attempt === 0 && f.store.job(id(stage))?.task_id === null));
        assert.equal(f.store.jobPayload(f.store.job(id("script"))!).manualRescriptId, undefined);
    } finally { await f.close(); }
});

test("successful isolated rescript restores manual pause without dispatching downstream", async()=>{
    const f=await fixture();
    try {
        await f.p.pause(DRAMA,"manual");
        const id=`${DRAMA}:${EP}:script`, unrelated=`${DRAMA}:else:assets`;
        f.store.enqueue({id:unrelated,dramaId:DRAMA,episodeId:"else",kind:"assets",stage:"assets",dedupeKey:unrelated});
        await f.p.rescript(EP,{instruction:"only this episode"});
        const claim=f.store.claimById(id)!;
        await executeClaim(claim,{store:f.store,execute:()=> (f.p as any).execute(claim),ownsClaim:()=>true,afterCommit:()=>{}});
        assert.equal(f.store.job(id)?.status,"succeeded");
        assert.equal(f.store.get(DRAMA)?.status,"paused");
        assert.equal(f.store.get(DRAMA)?.pause_reason,"manual");
        assert.equal(f.store.job(unrelated)?.status,"queued");
    } finally {await f.close();}
});

test("首次改编无阶段作业记录时，直接入队本集并正确透传所有设置", async () => {
    const f = await fixture();
    try {
        const options = { hook: "手动开场", storyboardRules: { pacing: "慢" } } as const;
        await f.p.rescript(EP, { instruction: "新集真实指令", model: "plan-model-x", options });
        const row = f.store.job(`${DRAMA}:${EP}:script`)!;
        assert.deepEqual(f.store.jobPayload(row).options, options);
        assert.equal(f.store.jobPayload(row).model, "plan-model-x");
        assert.equal(f.store.jobPayload(row).instruction, "新集真实指令");
        const claim = f.store.claimById(row.id, row)!;
        await executeClaim(claim, { store: f.store, execute: () => (f.p as any).execute(claim), ownsClaim: () => true, afterCommit: () => {} });
        assert.match(String(f.state.proposalBodies[0].instruction), /新集真实指令/);
        assert.equal(f.state.proposalBodies[0].model, "plan-model-x");
        assert.equal(f.state.proposalBodies[0].hook, "手动开场");
    } finally { await f.close(); }
});

test("review 关闭恢复原终态，保留下游且不会意外恢复暂停剧目；拒绝过期审阅", async () => {
    const f = await fixture();
    try {
        const id = `${DRAMA}:${EP}:script`, next = `${DRAMA}:${EP}:assets`;
        f.store.upsert({ dramaId: DRAMA, status: "paused", pauseReason: "manual" });
        f.store.enqueue({ id, dramaId: DRAMA, episodeId: EP, kind: "script", stage: "script", dedupeKey: id, payload: { episodeId: EP, model: "old" } });
        const oldClaim = f.store.claimById(id)!;
        f.store.markRunning(oldClaim.id, "old-task");
        f.store.succeed(id, { old: true });
        const prior = f.store.job(id)!;
        f.store.enqueue({ id: next, dramaId: DRAMA, episodeId: EP, kind: "assets", stage: "assets", dedupeKey: next });
        const oldNext = f.store.job(next)!;
        await f.p.rescript(EP, { instruction: "candidate" });
        assert.equal(f.store.claimById(next, oldNext), undefined, "旧调度快照不能越过候选隔离");
        const claim = f.store.claimById(id)!;
        f.store.awaitScriptProposalReview(id, "candidate-op");
        const review = f.store.job(id)!;
        assert.equal(f.store.finishScriptProposalReview(review, "other-op", "decline"), false);
        assert.equal(f.store.claimById(next, oldNext), undefined, "待审不能运行下游");
        assert.equal(f.store.finishScriptProposalReview(review, "candidate-op", "decline"), true);
        assert.deepEqual(f.store.job(id), prior, "精确恢复原有成功作业、尝试记录与任务号");
        assert.deepEqual(f.store.job(next), oldNext);
        assert.equal(f.store.get(DRAMA)?.status, "paused");
        assert.equal(f.store.get(DRAMA)?.pause_reason, "manual");
        assert.equal(f.store.finishScriptProposalReview(review, "candidate-op", "apply"), false, "旧快照不能再次提交");
        assert.equal(f.store.ownsManualRescript(claim), false);
        assert.deepEqual(f.state.episodePatches, []);
        assert.equal(f.state.production.draft.director.source.shots[0].id, OLD_SHOT);
    } finally { await f.close(); }
});

test("取消未领取改编：同事务恢复原 script 和暂停范围，下游不变，旧取消快照不再有效", async () => {
    const f = await fixture();
    try {
        const id = `${DRAMA}:${EP}:script`, next = `${DRAMA}:${EP}:assets`;
        f.store.upsert({ dramaId: DRAMA, status: "paused", pauseReason: "manual" });
        f.store.enqueue({ id, dramaId: DRAMA, episodeId: EP, kind: "script", stage: "script", dedupeKey: id });
        f.store.succeed(id, { old: true });
        const prior = f.store.job(id)!;
        f.store.enqueue({ id: next, dramaId: DRAMA, episodeId: EP, kind: "assets", stage: "assets", dedupeKey: next });
        const priorNext = f.store.job(next)!;
        const request = await f.p.rescript(EP, { instruction: "cancel me" });
        const candidate = f.store.job(id)!;
        assert.equal(f.store.get(DRAMA)?.status, "running");
        assert.equal(f.p.cancelJobManually(DRAMA, id).canceled, true);
        assert.deepEqual(f.store.job(id), prior);
        assert.deepEqual(f.store.job(next), priorNext);
        assert.equal(f.store.get(DRAMA)?.status, "paused");
        assert.equal(f.store.cancelQueuedManualRescript(candidate), false);
        assert.equal(f.p.cancelJobManually(DRAMA, id).canceled, false);
        const replacement = await f.p.rescript(EP, { instruction: "cancel me" });
        assert.notEqual(request.manualRescriptId, replacement.manualRescriptId);
    } finally { await f.close(); }
});

test("成功候选亦不能删除仍在途的旧段或其回执", async () => {
    const f = await fixture();
    try {
        f.store.upsert({ dramaId: DRAMA, status: "running" });
        const segment = `${DRAMA}:${EP}:segment_video:old`;
        f.store.enqueue({ id: segment, dramaId: DRAMA, episodeId: EP, kind: "segment_video", stage: "segment_video", dedupeKey: segment, payload: { segmentId: OLD_SEG } });
        f.store.claimById(segment);
        f.store.markRunning(segment, "old-active-task");
        const prior = f.store.job(segment)!;
        await f.p.rescript(EP, { instruction: "新候选" });
        const row = f.store.claimById(`${DRAMA}:${EP}:script`)!;
        await assert.rejects(() => (f.p as any).execute(row), /RESCRIPT_DOWNSTREAM_ACTIVE/);
        assert.deepEqual(f.store.job(segment), prior, "在途作业与回执不得删掉或重排");
        assert.equal(f.state.episodePatches.length, 0, "尚未修改旧剧本");
        assert.equal(f.state.opsBatches.length, 0, "尚未重拆旧镜");
        assert.equal(f.store.finishManualRescript(f.store.job(row.id)!), false);
    } finally { await f.close(); }
});

test("单集重新改编不给同剧目其它集补作业（plan 按集过滤）", async () => {
    const other = "ep-other-rescript";
    const f = await fixture({ extraEpisodes: [other] });
    try {
        for (const stage of ["script", "assets", "prompts", "video", "render"]) {
            f.store.enqueue({ id: `${DRAMA}:${EP}:${stage}`, dramaId: DRAMA, episodeId: EP, kind: stage as any, stage, dedupeKey: `${DRAMA}:${EP}:${stage}`, payload: { episodeId: EP } });
        }
        await (f.p as any).rescript(EP, { instruction: "只改本集" });
        const otherJobs = f.store.listJobs(DRAMA).filter((j) => j.episode_id === other);
        assert.deepEqual(otherJobs, [], "没有给其它集入队 script/assets/... 作业");
        assert.equal(f.store.listJobs(DRAMA).filter((j) => j.episode_id === EP).length, 5, "本集作业照常重建");
    } finally { await f.close(); }
});

test("结构化引用随拆镜落库：ops 带 characters/shotInputs.assetIds，编造 id 被白名单过滤", async () => {
    const f = await fixture();
    try {
        await (f.p as any).runScript(EP, DRAMA, {});
        // 提示词注入了注册表/道具清单
        const storyboardPrompt = f.state.generationPrompts.join("\n");
        assert.ok(storyboardPrompt.includes("CHAR-DAOKE｜刀客"), "提示词含角色清单");
        assert.ok(storyboardPrompt.includes("PROP-DAO｜长刀"), "提示词含道具清单");
        // 写稿批次的 replace op 带结构化引用
        const batch = f.state.opsBatches[0];
        const replace = batch.find((op) => op.type === "replace_director_scene_storyboard")!;
        const shots = replace.shots as Array<Record<string, any>>;
        assert.equal(shots.length, 3);
        assert.deepEqual(shots[0].characters, ["CHAR-DAOKE"]);
        assert.deepEqual(shots[1].characters, ["CHAR-SHAONIAN", "CHAR-DAOKE"], "非法 id 丢弃、重复去重、保序");
        assert.equal(shots[2].characters, undefined, "只有编造 id 的镜头不带空 characters 字段");
        for (const shot of shots) {
            assert.equal(shot.scene_id, ENV, "scene_id 必须是 environmentId");
            assert.equal(Object.hasOwn(shot, "assetIds"), false);
        }
        const inputs = replace.shotInputs as Record<string, { assetIds: string[]; keyframePolicy: string }>;
        const ids = shots.map((shot) => String(shot.id));
        assert.deepEqual(Object.keys(inputs).sort(), [...ids].sort());
        assert.deepEqual(inputs[ids[0]].assetIds, ["PROP-DAO"]);
        assert.deepEqual(inputs[ids[1]].assetIds, ["PROP-DAO"], "编造的 PROP-FAKE 被过滤，合法的 PROP-DAO 保留");
        assert.deepEqual(inputs[ids[2]].assetIds, []);
        for (const id of ids) assert.equal(inputs[id].keyframePolicy, "none");
    } finally { await f.close(); }
});

test("无本集章节映射时拆镜不注入整份 sourceScript（避免跨集重复镜头）", async () => {
    const f = await fixture({ emptyChapters: true });
    try {
        await (f.p as any).runScript(EP, DRAMA, {});
        const prompts = f.state.generationPrompts.join("\n");
        assert.ok(!prompts.includes("皇宫大火"), "拆镜提示词不得含全书独有剧情");
        assert.ok(!prompts.includes("边关雪战"), "拆镜提示词不得含别集剧情");
        assert.ok(!prompts.includes("深海沉船"), "拆镜提示词不得含别集剧情");
        assert.ok(f.state.opsBatches.length > 0, "没有原文时仍用本集分场文本正常拆镜");
    } finally { await f.close(); }
});

test("拆镜登记 subject 并写 shot.subject_usages（按集核查结构化资产口径）", async () => {
    const f = await fixture();
    try {
        await (f.p as any).runScript(EP, DRAMA, {});
        const clear = f.state.opsBatches[0]?.[0];
        assert.equal(clear?.type, "set_director_production");
        const subjects = (clear?.director?.source?.subject_registry || []) as Array<{ id: string }>;
        assert.ok(subjects.some(s => s.id === "CHAR-DAOKE"), "角色登记为 subject");
        assert.ok(subjects.every(s => Array.isArray((s as any).pictureBindings)), "subject 带 pictureBindings 数组");
        const withUsage = f.state.opsBatches[0]
            .filter(op => op.type === "replace_director_scene_storyboard")
            .flatMap(op => op.shots as Array<Record<string, unknown>>)
            .filter(shot => Array.isArray(shot.subject_usages) && shot.subject_usages.length > 0);
        assert.ok(withUsage.length > 0, "镜头带结构化 subject_usages");
        assert.ok(withUsage.some(shot => (shot.subject_usages as Array<{ subjectId: string }>).some(u => u.subjectId === "CHAR-DAOKE")));
    } finally { await f.close(); }
});

test("章节读取短暂 503 会重试并注入原文，不让拆镜退化成梗概", async () => {
    const f = await fixture({ flakyChapters: 2 });
    try {
        await (f.p as any).runScript(EP, DRAMA, {});
        assert.equal(f.state.chapterRequests, 3, "读失败两次后第三次成功");
        assert.ok(f.state.generationPrompts.join("\n").includes("刀客推门而入"), "章节正文必须进入拆镜提示词");
    } finally { await f.close(); }
});

test("章节读取持续失败时拒绝写稿，不用分场梗概生成低质分镜", async () => {
    const f = await fixture({ failChapters: true });
    try {
        await assert.rejects(() => (f.p as any).runScript(EP, DRAMA, {}), /EPISODE_CHAPTERS_UNAVAILABLE/);
        assert.equal(f.state.opsBatches.length, 0, "读不到原文时不能落任何写稿批次");
    } finally { await f.close(); }
});

test("造型绑定指向本集实体节点，并在镜头 usage 里选中对应造型", async () => {
    const { registerStoryboardSubjects } = await import("./pipeline.js");
    const ops = [{
        type: "replace_director_scene_storyboard", sceneId: "SC1",
        shots: [{ id: "SH1", scene_id: "ENV1", characters: ["CHAR1"], duration_frames: 96 }],
        segments: [{ id: "SEG1", shot_ids: ["SH1"] }], shotInputs: { SH1: { keyframePolicy: "none", assetIds: [] } },
    }];
    const subjects = registerStoryboardSubjects(
        {
            character_registry: [{ id: "CHAR1", name: "甲" }],
            scene_registry: [{ id: "ENV1", name: "场景" }],
            asset_plan: [
                { id: "AST_CHAR", entity_id: "CHAR1", kind: "character", asset_name: "甲" },
                { id: "AST_SCENE", entity_id: "ENV1", kind: "scene", asset_name: "场景" },
            ],
        },
        ops as any, "ep1", "canvas1",
        { AST_CHAR: { nodeId: "node-char" }, AST_SCENE: { nodeId: "node-scene" } },
    );
    const char = subjects.find(s => s.id === "CHAR1")!;
    assert.equal(char.pictureBindings[0].assetId, "AST_CHAR");
    assert.deepEqual(char.pictureBindings[0].sourceNode, { projectId: "canvas1", nodeId: "node-char" });
    assert.deepEqual(char.pictureBindings[0].provides, ["identity"]);
    const scene = subjects.find(s => s.id === "ENV1")!;
    assert.deepEqual(scene.pictureBindings[0].provides, ["environment"]);
    const usage = (ops[0].shots as Array<Record<string, any>>)[0].subject_usages as Array<Record<string, any>>;
    assert.deepEqual(usage.find(u => u.subjectId === "CHAR1")?.pictureBindingIds, [char.pictureBindings[0].id]);
    assert.deepEqual(usage.find(u => u.subjectId === "ENV1")?.referencePurpose, ["environment"]);
    const { resolveSubjectPictureBindingIds } = await import("@basketikun/canvas-agent/drama/production-contract");
    const resolved = resolveSubjectPictureBindingIds(char, usage.find(u => u.subjectId === "CHAR1"));
    assert.deepEqual(resolved.bindingIds, [char.pictureBindings[0].id], "编译会选中本镜对应的造型绑定");
    assert.deepEqual(resolved.issues, []);
});

test("重拆镜按镜头实际场景实体或资产 ID 选择图片，不被剧本场次背景抢占", async () => {
    const { registerStoryboardSubjects } = await import("./pipeline.js");
    const { deriveSegmentReferenceBindings } = await import("./segment-reference-bindings.js");
    const source = {
        scene_registry: [{ id: "ENV_A", name: "章节环境" }, { id: "ENV_B", name: "实际环境" }],
        asset_plan: [
            { id: "ASSET_A", entity_id: "ENV_A", kind: "scene" },
            { id: "ASSET_B", entity_id: "ENV_B", kind: "scene" },
        ],
    };
    const op = {
        type: "replace_director_scene_storyboard",
        shots: [
            { id: "SH1", scene_id: "ENV_A" },
            { id: "SH2", scene_id: "ENV_A#2" },
            { id: "SH3", scene_id: "ENV_A" },
            { id: "SH4", scene_id: "ENV_A" },
        ] as Array<Record<string, any>>,
        shotInputs: {
            SH1: { sceneAssetId: "ENV_B" },
            SH2: { sceneAssetId: "ASSET_B" },
            SH3: { sceneAssetId: "UNKNOWN" },
            SH4: {},
        },
    };
    const assets = {
        ASSET_A: { nodeId: "node-a", storageKey: "image:a" },
        ASSET_B: { nodeId: "node-b", storageKey: "image:b" },
    };
    const subjects = registerStoryboardSubjects(source, [op], "ep1", "canvas1", assets);
    assert.deepEqual(op.shots[0].subject_usages.map((u: any) => u.subjectId), ["ENV_B"]);
    assert.deepEqual(op.shots[1].subject_usages.map((u: any) => u.subjectId), ["ENV_B"]);
    assert.equal(op.shots[2].subject_usages, undefined, "未核实覆盖不能被自动正式绑定到其他场景");
    assert.deepEqual(op.shots[3].subject_usages.map((u: any) => u.subjectId), ["ENV_A"]);
    const result = deriveSegmentReferenceBindings({ ...source, subject_registry: subjects },
        { assets, shotInputs: op.shotInputs }, "seg", ["SH1", "SH2"], op.shots);
    assert.deepEqual(result.bindings.map(b => b.assetId), ["ASSET_B"]);
    assert.equal(result.bindings[0].storageKey, "image:b");
    assert.deepEqual(result.referencesByShot, { SH1: [1], SH2: [1] });
});

test("subject_usages 通过真实 directorSourceV2Diagnostics 校验", async () => {
    const { directorSourceV2Diagnostics } = await import("@basketikun/canvas-agent/drama/production-contract");
    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        subject_registry: [
            { id: "CHAR-A", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR-A" },
              pictureBindings: [{ id: "pb-CHAR-A", assetId: "AST_CHAR", sourceNode: { projectId: "canvas", nodeId: "node-char" }, selection: { mode: "node_selection" }, provides: ["identity"], retain: [], exclude: [], applicableState: {}, defaultFor: ["identity"] }] },
            { id: "ENV-A", kind: "scene", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "scene", id: "ENV-A" },
              pictureBindings: [{ id: "pb-ENV-A", assetId: "AST_SCENE", sourceNode: { projectId: "canvas", nodeId: "node-scene" }, selection: { mode: "node_selection" }, provides: ["environment"], retain: [], exclude: [], applicableState: {}, defaultFor: ["environment"] }] },
        ],
        character_registry: [{ id: "CHAR-A", name: "甲" }], scene_registry: [{ id: "ENV-A", name: "场景" }],
        script_scenes: [{ id: "SC1", scene_id: "ENV-A", text: "正文" }],
        asset_plan: [], asset_cards: [], utterances: [],
        shots: [{ id: "SH1", scene_id: "ENV-A", source_scene_id: "SC1", timeline_id: "main", story_order: 0, duration_frames: 96,
            subject_usages: [
                { subjectId: "CHAR-A", presentation: "visible", referencePurpose: ["identity"], pictureBindingIds: ["pb-CHAR-A"] },
                { subjectId: "ENV-A", presentation: "state_context", referencePurpose: ["environment"], pictureBindingIds: ["pb-ENV-A"] },
            ] }],
        segments: [{ id: "SEG1", shot_ids: ["SH1"], mode: "auto" }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    assert.deepEqual(directorSourceV2Diagnostics(source), [], "subject 与 usage 必须被真实契约接受");
});

test("真实 scene-storyboard 校验：不清空会撞 Clip 集合约束，清空后不同 Clip 数可整批写回", () => {
    const example = productionOperationContract("set_director_production").operations[0].example;
    assert.equal(example.type, "set_director_production");
    if (example.type !== "set_director_production") throw new Error("fixture");
    const director = structuredClone(example.director) as any;
    director.source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        script_scenes: [{ id: "SC1", scene_id: ENV, scene_name: "山神庙", text: "旧稿", beat_ids: ["B1"] }],
        scene_registry: [{ id: ENV, name: "山神庙" }],
        subject_registry: [], character_registry: [], asset_plan: [], asset_cards: [],
        shots: [{ id: OLD_SHOT, source_scene_id: "SC1", scene_id: ENV, timeline_id: "main", story_order: 0, duration_frames: 96 }],
        segments: [{ id: OLD_SEG, shot_ids: [OLD_SHOT], mode: "T2VA" }],
        utterances: [],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    const replacement = {
        sceneId: "SC1",
        shots: ["NEW-1", "NEW-2", "NEW-3"].map(id => ({ id, source_scene_id: "SC1", scene_id: ENV, duration_frames: 96 })),
        segments: [
            { id: "NEW-SEG-A", shot_ids: ["NEW-1", "NEW-2"], mode: "T2VA" },
            { id: "NEW-SEG-B", shot_ids: ["NEW-3"], mode: "T2VA" },
        ],
        shotInputs: Object.fromEntries(["NEW-1", "NEW-2", "NEW-3"].map(id => [id, { keyframePolicy: "none", assetIds: [] }])),
    };
    // 不清空：新 Clip ID 集合与旧的不同 → 后端硬约束拒绝（这正是旧代码跳过重拆的原因）。
    assert.throws(() => replaceDirectorSceneStoryboard(structuredClone(director), replacement as any), /SCENE_STORYBOARD_SEGMENTS/);
    // 清空本场 shots/segments 后，同样草案被接受，Clip 数可从 1 变 2。
    const cleared = structuredClone(director);
    cleared.source.shots = [];
    cleared.source.segments = [];
    replaceDirectorSceneStoryboard(cleared, replacement as any);
    assert.deepEqual((cleared.source.shots as any[]).map(s => s.id), ["NEW-1", "NEW-2", "NEW-3"]);
    assert.deepEqual((cleared.source.segments as any[]).map(s => s.id), ["NEW-SEG-A", "NEW-SEG-B"]);
});

test("段提示词作业已失败时，重写提示词的扇出会复活它而不是永久跳过", async () => {
    const f = await fixture();
    try {
        (f.state.production.draft.director.source as any).segments = [
            { id: "SEG-A", shot_ids: ["SH-A"], mode: "ref2va" },
            { id: "SEG-B", shot_ids: ["SH-B"], mode: "ref2va" },
        ];
        const keyA = `${DRAMA}:${EP}:segment_prompt:0`;
        f.store.enqueue({ id: keyA, dramaId: DRAMA, episodeId: EP, kind: "segment_prompt", stage: "segment_prompt", priority: 0, dedupeKey: keyA,
            label: "段1", payload: { episodeId: EP, episodeNumber: 1, segmentIndex: 0, segmentId: "SEG-A" } });
        // 模拟历史失败（重试耗尽后停在 failed）。
        f.store.db.prepare("UPDATE drama_pipeline_jobs SET status='failed', error='TASK_FAILED: fixture' WHERE id=?").run(keyA);

        await (f.p as any).fanoutSegmentJobs(EP, DRAMA, { id: `${DRAMA}:${EP}:prompts`, payload_json: JSON.stringify({ episodeId: EP, episodeNumber: 1 }) } as any, "segment_prompt");

        const revived = f.store.job(keyA)!;
        assert.equal(revived.status, "queued", "失败过的段作业要被重新排队");
        assert.equal(revived.error, null);
        const fresh = f.store.listEpisodeSegmentJobs(DRAMA, EP).find(job => f.store.jobPayload(job).segmentId === "SEG-B")!;
        assert.equal(fresh.status, "queued", "缺失的段作业照常新建");
    } finally {
        await f.close();
    }
});

test("本集角色 registry 为空时，runScript 先从兄弟集真实登记补齐再拆镜", async () => {
    const siblingSource = {
        asset_plan: [
            { id: "asset-character-daoke", kind: "character", entity_id: "CHAR-DAOKE", asset_name: "刀客" },
            { id: "asset-character-shaonian", kind: "character", entity_id: "CHAR-SHAONIAN", asset_name: "少年" },
        ],
        character_registry: [
            { id: "CHAR-DAOKE", name: "刀客" },
            { id: "CHAR-SHAONIAN", name: "少年" },
        ],
        scene_registry: [{ id: ENV, name: "山神庙" }],
    };
    const f = await fixture({
        emptyCharacterRegistry: true,
        extraEpisodes: ["ep-sibling"],
        siblingProduction: { revision: 1, draft: { director: { source: siblingSource, assets: {}, artifacts: [], shotInputs: {} } } },
    });
    try {
        await (f.p as any).runScript(EP, DRAMA, { instruction: "按新原文改编" });
        const setDirector = f.state.opsBatches.flat().find(op => op.type === "set_director_production") as any;
        assert.ok(setDirector, "应有整份源稿写回");
        const ids = (setDirector.director.source.character_registry || []).map((row: any) => String(row.id));
        assert.ok(ids.includes("CHAR-DAOKE") && ids.includes("CHAR-SHAONIAN"), `拆镜前需补齐兄弟集角色，实际 ${ids.join(",")}`);
        const planIds = (setDirector.director.source.asset_plan || []).map((row: any) => String(row.id));
        assert.ok(planIds.includes("asset-character-daoke"));
        assert.ok(f.state.generationPrompts.some(prompt => prompt.includes("刀客")), "拆镜 prompt 应拿到补齐的角色引用");
    } finally {
        await f.close();
    }
});

test("fresh modern automatic script registers model-identified shared assets before storyboard prompt", async () => {
    const f = await fixture();
    try {
        const source=f.state.production.draft.director.source;
        source.shots=[]; source.segments=[]; source.asset_plan=[]; source.asset_cards=[]; source.character_registry=[];
        source.scene_registry=[{id:ENV,name:"山神庙"}];
        (f.p as any).versionedReview=()=>true;
        let extracted=0;
        (f.p as any).sharedExtraction=async (_drama:string,input:any)=>{
            extracted++; assert.match(input.synopsis,/刀客推门而入/);
            return {catalog:[],assets:[
                {kind:"character",name:"刀客",appearance:"黑衣",sharedAssetId:null,identityEvidence:"原文"},
                {kind:"character",name:"少年",appearance:"蓝衣",sharedAssetId:null,identityEvidence:"原文"},
                {kind:"scene",name:"山神庙",appearance:"木门石阶",sharedAssetId:null,identityEvidence:"原文"},
                {kind:"prop",name:"长刀",appearance:"刀身",sharedAssetId:null,identityEvidence:"原文"},
            ]};
        };
        (f.p as any).registerNewSharedAsset=async (_drama:string,_episode:string,op:any)=>({...op,assetPlan:{...op.assetPlan,sharedSource:{dramaId:DRAMA,assetId:op.assetPlan.id,sourceProjectId:"shared",sourceNodeId:"node-"+op.assetPlan.id}}});
        await (f.p as any).runScript(EP, DRAMA,{});
        assert.equal(extracted,1);
        const first=f.state.opsBatches.find(batch=>batch.some(op=>op.type==="create_manual_director_asset"))!;
        assert.equal(first.length,4);
        assert.ok(first.some(op=>op.attachExistingEntity && op.assetPlan.entity_id===ENV));
        assert.ok(first.every(op=>op.assetPlan.sharedSource.assetId===op.assetPlan.id));
        const modelPrompt=f.state.generationPrompts.join("\n");
        assert.match(modelPrompt,/刀客/); assert.match(modelPrompt,/长刀/);
        assert.ok(first.filter(op=>op.registryKind==="character").every(op=>modelPrompt.includes(op.registryEntity.id)));
        assert.ok(first.filter(op=>op.assetPlan.kind==="prop").every(op=>modelPrompt.includes(op.assetPlan.id)));
    } finally { await f.close(); }
});

test("actual script pipeline persists original offsets, silent actor and explicit reference into formal Shot", async () => {
    const original = "刀客推门而入。少年抬起头。雨停月出。";
    const sourceScopedReply = JSON.stringify({ scenes: [{ sceneName:"山神庙", beats: [
        { title:"推门", action:"刀客推开门", sourceQuote:"刀客推门而入。", character_ids:["CHAR-DAOKE"], offscreen_character_ids:[], prop_ids:[], seconds:4 },
        { title:"抬头", action:"少年默默抬头", sourceQuote:"少年抬起头。", character_ids:["CHAR-SHAONIAN"], offscreen_character_ids:[], prop_ids:[], seconds:4 },
        { title:"月出", action:"雨停月出", sourceQuote:"雨停月出。", character_ids:[], offscreen_character_ids:[], prop_ids:[], seconds:4 },
    ] }] });
    const f = await fixture({ ownedSource: original, sourceScopedReply });
    try {
        const result = await (f.p as any).runScript(EP, DRAMA, {});
        const shots = f.state.production.draft.director.source.shots;
        assert.equal(shots.length, 3);
        assert.equal(result.sourceCoverage.status, "text_anchored");
        assert.equal(result.sourceCoverage.semanticVerified, false);
        assert.equal(result.sourceCoverage.totalUnclassifiedReferences, 0);
        assert.match(f.state.generationPrompts[0], /本批原文·位置/);
        assert.deepEqual(shots[1].characters, ["CHAR-SHAONIAN"]);
        const anchors = shots.map((shot: any) => shot.sourceAnchor);
        assert.ok(anchors.every((anchor: any) => anchor.unit === "utf16" && /^[\da-f]{64}$/.test(anchor.sourceDigest)));
        assert.equal(new Set(anchors.map((anchor:any) => anchor.sourceDigest)).size, 1);
        assert.deepEqual(shots.map((shot: any) => original.slice(shot.sourceAnchor.start, shot.sourceAnchor.end)), shots.map((shot: any) => shot.sourceQuote));
        assert.equal(shots.map((shot: any) => shot.sourceQuote).join(""), original);
    } finally { await f.close(); }
});

test("opt-in independent semantic audit writes silent action and reference to actual formal storyboard without whole episode rerun", async () => {
    const original = "刀客推门而入。少年抬起头。";
    const sourceScopedReply = JSON.stringify({ scenes: [{ sceneName:"山神庙", beats: [
        { title:"推门", action:"刀客推开门", sourceQuote:"刀客推门而入。", character_ids:["CHAR-DAOKE"], offscreen_character_ids:[], prop_ids:[], seconds:4 },
        { title:"反应", action:"刀客凝视前方", sourceQuote:"少年抬起头。", character_ids:["CHAR-DAOKE"], offscreen_character_ids:[], prop_ids:[], seconds:4 },
    ] }] });
    const auditReply = JSON.stringify({ shots: [{ index:0, status:"covered" }, {
        index:1, status:"omission", evidence:"少年抬起头", missingAction:"少年默默抬起头", visible:["CHAR-SHAONIAN"], offscreen:[], props:[],
    }] });
    const f = await fixture({ ownedSource: original, sourceScopedReply, auditReply });
    try {
        f.store.saveRuntimeSetting("storyboard.layers.semanticAudit.enabled", true);
        const result = await (f.p as any).runScript(EP, DRAMA, {});
        const shots = f.state.production.draft.director.source.shots;
        assert.equal(shots.length, 2);
        assert.equal(result.sourceCoverage.semanticAudit.status, "repair_applied_unverified");
        assert.equal(result.sourceCoverage.semanticAudit.repairedBatches, 1);
        assert.deepEqual(shots[1].characters, ["CHAR-DAOKE", "CHAR-SHAONIAN"]);
        assert.match(shots[1].action, /少年默默抬起头/);
        assert.equal(shots[1].sourceQuote, "少年抬起头。");
        assert.equal(f.state.generationPrompts.length, 2);
        assert.match(f.state.generationPrompts[1], /独立原文语义核对/);
    } finally { await f.close(); }
});
