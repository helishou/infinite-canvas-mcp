/**
 * 强制重写段提示词单测：
 * - 默认（execute 的 prompts 段）仍跳过画布已有非空 prompt 的段，不重复跑 LLM；
 * - forceRewrite=true / rewritePrompts(episodeId) 忽略旧 prompt，逐段用真 LLM 重写并
 *   update_h3_segment 写回 prompt / referenceBindings / referenceOrder / taskMode；
 * - 二次 runPrompts 跳过已写段；写入四字段经真画布 op 与编译投影后仍存活。
 * 用本地 HTTP 服务替身只隔离网络边界；DramaPipeline、buildSegmentWriterPrompt、generateText、
 * cleanWrittenPrompt、condense 与写回链路都是真实代码路径。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { H3_RUNTIME_SEGMENT_FIELDS } from "@basketikun/canvas-agent/runtime-fields";
import { BackendDatabase } from "../db.js";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { CLIP_PROJECTION_FIELDS, clipInputHash } from "./clip-inputs.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

// 同一份测试同时兼容项目自带 runner（node:test）与验收用的 `npx vitest run`：
// vitest 运行时它注入自己的 test 收集器；否则回退到 node:test。断言统一用 node:assert，
// 两个 runner 下都是真断言（不是 mock-only）。
type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

const EP = "ep-force-rewrite";
const DRAMA = "d-force-rewrite";
const CANVAS = "canvas-force-rewrite";
const OLD_PROMPT = "旧的烂提示词-待重写";
/** LLM 原始回包（六段式英文段名 + 对白协议；含中文「参考图N」仅测对齐兜底）。 */
const GENERATED_PROMPT = "subject_definitions:\n<Subject 1> is 甲 in <Picture 1>\nsummary:\n[Ref2VA] 甲撑伞。\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n<Subject 1> (S1) says with <voice>: <d>[Chinese] 我等你</d>\noverall_soundscape:\n雨声\nnon_diegetic_music:\nN/A 参考图1与参考图2";
/** 写回画布前的对齐结果：正文里残留的中文编号 → <Picture N>。 */
const ALIGNED_PROMPT = "subject_definitions:\n<Subject 1> is 甲 in <Picture 1>\nsummary:\n[Ref2VA] 甲撑伞。\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 0–2s — <Subject 1> (S1) says with <voice>: <d>[Chinese] 我等你</d>\noverall_soundscape:\n雨声\nnon_diegetic_music:\nN/A <Picture 1>与<Picture 2>";
const SHOT_VISUAL = "雪夜街道，主角撑伞远去";

type Op = { type: string; nodeId: string; segmentId: string; patch: { prompt?: string; [k: string]: unknown }; patchDelete?: string[] };

interface Fixture {
    p: DramaPipeline;
    state: {
        generationCalls: number; generationPrompts: string[]; ops: Op[];
        episodeReads: number; revision: number; expectedRevisions: number[];
        beforeReply?: (url: string) => Promise<void>;
    };
    close: () => Promise<void>;
}

async function fixture(utterances: unknown[] = [{ text: "我等你", speaker: "甲", start: { shotId: "shot-1" } }], imageModel = "fixture-image", alter?: (director: any) => void, fixedSlots?:number | { dynamicBounds: number[]; incomplete?: boolean }): Promise<Fixture> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-force-rewrite-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.close();
    const store = new PipelineStore(file);

    const state: Fixture["state"] = {
        generationCalls: 0, generationPrompts: [], ops: [], episodeReads: 0, revision: 7, expectedRevisions: [],
    };
    const canvasNodes = [{
        id: "h3-node-1",
        type: "h3",
        metadata: { segments: [{ id: "cs-1", prompt: OLD_PROMPT, productionClipProjection: { targetId: "seg-1" } }] },
    }];
    const production = {
        revision: 1,
        draft: { director: {
            // director.assets 是归档图真值；asset_cards.name 普遍为 None，名字只从 asset_plan 取。
            assets: {
                ASSET_SCENE: { storageKey: "image:scene-night" },
                ASSET_CHAR: { storageKey: "image:char-jia" },
                ASSET_PROP: { storageKey: "image:prop-umbrella" },
            },
            shotInputs: { "shot-1": { assetIds: ["ASSET_PROP"], keyframePolicy: "none" } },
            source: {
                fps_num: 24, fps_den: 1,
                asset_plan: [
                    { id: "ASSET_SCENE", kind: "scene", asset_name: "雪夜街道", entity_id: "ENV_NIGHT" },
                    { id: "ASSET_CHAR", kind: "character", asset_name: "甲", entity_id: "CHAR_JIA" },
                    { id: "ASSET_PROP", kind: "prop", asset_name: "油纸伞" },
                ],
                asset_cards: [
                    { id: "ASSET_SCENE", name: null }, { id: "ASSET_CHAR", name: null }, { id: "ASSET_PROP", name: null },
                ],
                scene_registry: [{ id: "ENV_NIGHT", name: "雪夜街道" }],
                character_registry: [{ id: "CHAR_JIA", name: "甲" }],
                segments: [{ id: "seg-1", title: "第一段", shot_ids: ["shot-1"], ending: "夜色渐深" }],
                shots: [{
                    id: "shot-1", scene_id: "ENV_NIGHT", characters: ["CHAR_JIA"],
                    visual: SHOT_VISUAL, duration_frames: 48, camera: { description: "缓慢推镜" },
                }],
                utterances,
            },
        } },
    };

    alter?.(production.draft.director);
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", async () => {
            const url = String(req.url || "").split("?")[0];
            if (state.beforeReply) await state.beforeReply(url);
            const body = Buffer.concat(chunks).toString("utf8");
            res.setHeader("Content-Type", "application/json");
            const send = (data: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify(data)); };

            if (req.method === "GET" && url === "/v1/models/fixed") {
                if (typeof fixedSlots === "object") {
                    if (req.url?.includes("omni_reference_budget=1")) return send({
                        id:"fixed", requested_model:"fixed", routing_mode:"llm", workflow_capability_provisional:true,
                        omni_reference_budget:{version:1,scope:"enabled_candidates_total_image_upper_bound",
                            status:fixedSlots.incomplete?"unverified":"verified",
                            max_images:Math.max(...fixedSlots.dynamicBounds),
                            candidates:fixedSlots.dynamicBounds.map((n,i)=>({workflow:"candidate-"+i,status:"verified",max_images:n}))}
                    });
                    return send({error:{code:"workflow_revision_unavailable",message:"dynamic"}},409);
                }
                return send({id:"fixed",capability:"video",media_inputs:{images:Array.from({length:fixedSlots??0},(_,i)=>"i"+i)}});
            }
            if (req.method === "GET" && url === `/drama/episodes/${EP}`) {
                state.episodeReads += 1;
                return send({ ok: true, episode: { id: EP, dramaId: DRAMA, title: "第1集" }, canvas: { id: CANVAS, nodes: canvasNodes } });
            }
            if (req.method === "GET" && url === `/drama/episodes/${EP}/production`) {
                return send({ ok: true, production });
            }
            if (req.method === "POST" && url === "/canvas/generation") {
                state.generationCalls += 1;
                const parsed = JSON.parse(body || "{}");
                state.generationPrompts.push(String(parsed.prompt || ""));
                return send({ ok: true, taskId: `task-${state.generationCalls}` });
            }
            if (req.method === "GET" && /^\/tasks\/task-\d+$/.test(url)) {
                return send({ ok: true, task: { status: "succeeded", result: { texts: [{ content: GENERATED_PROMPT }] } } });
            }
            if (req.method === "GET" && url === `/canvas/projects/${CANVAS}`) {
                return send({ ok: true, project: { id: CANVAS, revision: state.revision } });
            }
            if (req.method === "POST" && url === `/canvas/projects/${CANVAS}/ops`) {
                const parsed = JSON.parse(body || "{}");
                state.expectedRevisions.push(Number(parsed.expectedRevision || 0));
                if (Array.isArray(parsed.operations)) {
                    state.ops.push(...parsed.operations as Op[]);
                    // 模拟画布落盘：下一次 runPrompts 应看到已写 prompt 而跳过。
                    for (const op of parsed.operations as Op[]) {
                        if (op.type !== "update_h3_segment") continue;
                        const saved = canvasNodes[0].metadata.segments.find((s) => s.id === op.segmentId);
                        if (!saved) continue;
                        if (typeof op.patch?.prompt === "string") saved.prompt = op.patch.prompt as string;
                        if (Array.isArray(op.patch?.referenceBindings)) (saved as any).referenceBindings = op.patch.referenceBindings;
                        if (Array.isArray(op.patch?.referenceOrder)) (saved as any).referenceOrder = op.patch.referenceOrder;
                        if (typeof op.patch?.taskMode === "string") (saved as any).taskMode = op.patch.taskMode;
                        if (op.patchDelete?.includes("refItems")) delete (saved as any).refItems;
                    }
                }
                state.revision += 1;
                return send({ ok: true });
            }
            return send({ ok: false, error: `unexpected ${req.method} ${url}` }, 404);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const p = new DramaPipeline({ store, token: "t", baseUrl: `http://127.0.0.1:${port}`, resolveTextModel: () => "test-text-model", resolveImageModel: () => imageModel, ...(fixedSlots===undefined ? {} : {segmentQueueReader:{versionedReview:true,listEpisodes:()=>[],readEpisode:()=>({segments:[],canvasSegmentIds:new Map()})},settings:{get:(key:string)=>key==="ai.config"?{videoModel:"engine::fixed",channels:[{id:"engine",kind:"api",apiFormat:"openai",baseUrl:`http://127.0.0.1:${port}`,models:[{name:"fixed",capability:"video"}]}]}:undefined,set:()=>{}}}) });

    return {
        p, state,
        close: async () => {
            await p.stop();
            store.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

test("默认不传 forceRewrite：画布已有非空 prompt 的段被跳过，不跑 LLM、不写回（仅 H3 六段式跳过；旧格式重写）", async () => {
    const f = await fixture();
    try {
        // execute() 里 prompts 段的调用形态：不传第三参数。现行契约：只有 H3 六段式才跳过，
        // 旧素材稿 prompt（fixture 的 OLD_PROMPT）不是六段式，必须重写而不是被永久跳过。
        const result = await (f.p as any).runPrompts(EP, DRAMA);
        assert.equal(result.segments, 1);
        assert.equal(result.written, 1, "旧格式 prompt 不是六段式，应被重写");
        assert.equal(result.skipped, 0);
        assert.equal(f.state.generationCalls, 1, "调用文本 LLM 重写旧格式");
        assert.equal(f.state.ops.length, 1, "写回六段式链路");
    } finally { await f.close(); }
});

test("forceRewrite=true：写回 prompt/promptSourceHash/referenceBindings/referenceOrder/taskMode，且中文编号已对齐", async () => {
    const f = await fixture();
    try {
        const result = await (f.p as any).runPrompts(EP, DRAMA, { forceRewrite: true });
        assert.equal(result.segments, 1);
        assert.equal(result.written, 1);
        assert.equal(result.skipped, 0, "force 模式下旧 prompt 不再跳过");
        assert.equal(f.state.generationCalls, 1, "真跑了一次文本 LLM");
        assert.match(f.state.generationPrompts[0], /雪夜街道/, "生成请求带真实素材稿（含镜头画面）");
        assert.match(f.state.generationPrompts[0], /REFERENCE PICTURES/, "生成请求带参考图清单段落（六段式英文）");
        assert.match(f.state.generationPrompts[0], /<Picture 1>：雪夜街道/, "清单用 asset_plan.asset_name");
        assert.match(f.state.generationPrompts[0], /subject_definitions:/, "默认输出 H3 六段式段名");
        assert.match(f.state.generationPrompts[0], /参考：参考图1、参考图2、参考图3/, "每镜 references 进入素材稿");
        assert.equal(f.state.ops.length, 1);

        const op = f.state.ops[0];
        assert.equal(op.type, "update_h3_segment");
        assert.equal(op.nodeId, "h3-node-1");
        const patch = op.patch as Record<string, any>;
        for (const field of ["prompt", "promptSourceHash", "referenceBindings", "referenceOrder", "taskMode"]) {
            assert.ok(Object.hasOwn(patch, field), `patch 必须显式带 ${field}`);
        }
        // 出处哈希必须显式随 patch 写回（fixture 的 director 无 sourceHash → 空串），
        // 否则 segment-state 判不出「镜头改过、提示词过期」。
        assert.equal(patch.promptSourceHash, "");
        assert.equal(patch.prompt, ALIGNED_PROMPT, "写回的是对齐后的新提示词");
        assert.match(patch.prompt, /<Picture 1>/);
        assert.doesNotMatch(patch.prompt, /参考图/, "中文参考图编号已全部转成 <Picture N>");
        assert.notEqual(patch.prompt, OLD_PROMPT, "旧烂提示词已被替换");
        assert.deepEqual((patch.referenceBindings as any[]).map((b) => b.assetId), ["ASSET_SCENE", "ASSET_CHAR", "ASSET_PROP"]);
        assert.deepEqual((patch.referenceBindings as any[]).map((b) => b.label), ["<Picture 1>", "<Picture 2>", "<Picture 3>"]);
        assert.deepEqual(patch.referenceOrder, (patch.referenceBindings as any[]).map((b) => b.id));
        assert.equal(patch.taskMode, "ref2va");
        assert.ok(op.patchDelete?.includes("refItems"), "清掉旧勾选态");
        assert.equal(f.state.expectedRevisions[0], 7, "expectedRevision 即时重读当前项目 revision");
    } finally { await f.close(); }
});

test("forceRewrite：一镜多句 utterance 全部进 writer 素材稿，按 localFrame 排序", async () => {
    // 故意打乱数组顺序，验证按 start.localFrame 排序而不是「取第一句」或原数组顺序。
    const utterances = [
        { text: "第三句台词", speaker: "丙", start: { shotId: "shot-1", localFrame: 40 } },
        { text: "第一句台词", speaker: "甲", start: { shotId: "shot-1", localFrame: 0 }, end: { shotId: "shot-1", localFrame: 17 } },
        { text: "第二句台词", speaker: "乙", start: { shotId: "shot-1", localFrame: 20 } },
    ];
    const f = await fixture(utterances);
    try {
        const result = await (f.p as any).runPrompts(EP, DRAMA, { forceRewrite: true });
        assert.equal(result.written, 1);
        assert.equal(f.state.generationCalls, 1, "一次 writer LLM 调用承载全部台词");
        const prompt = f.state.generationPrompts[0];
        const draft = prompt.slice(prompt.indexOf("SOURCE DRAFT"));
        const lines = draft.split("\n").filter(line => line.startsWith("台词："));
        assert.deepEqual(lines, [
            "台词：甲：“第一句台词”",
            "台词：乙：“第二句台词”",
            "台词：丙：“第三句台词”",
        ], "一镜三句全部进提示词，按 localFrame 排序");
        assert.match(draft, /onset 0\.000s; end 0\.708s/, "保留台词独立帧窗，而非使用整个镜头时长");
        assert.match(draft, /onset 1\.667s; end unmarked/, "没有终点时不杜撰");
        assert.ok(!draft.includes("绝对无台词"), "有台词时不写「绝对无台词」");
    } finally { await f.close(); }
});

test("rewritePrompts(episodeId)：从 episode 查 dramaId，再以 forceRewrite 重写已有提示词", async () => {
    const f = await fixture();
    try {
        await assert.rejects(() => f.p.rewritePrompts(EP, [0], "another-drama"), /EPISODE_DRAMA_MISMATCH/);
        assert.equal(f.state.generationCalls, 0);
        const result = await (f.p as any).rewritePrompts(EP);
        assert.deepEqual(result, { segments: 1, written: 1, skipped: 0 });
        assert.ok(f.state.episodeReads >= 1, "通过 episode 查询拿到所属 dramaId");
        assert.equal(f.state.generationCalls, 1);
        assert.equal(f.state.ops[0].patch.prompt, ALIGNED_PROMPT);
    } finally { await f.close(); }
});

test("幂等：首次写入后二次 runPrompts 跳过，不再跑 LLM / 不再发 op", async () => {
    const f = await fixture();
    try {
        const first = await (f.p as any).runPrompts(EP, DRAMA, { forceRewrite: true });
        assert.equal(first.written, 1);
        const second = await (f.p as any).runPrompts(EP, DRAMA);
        assert.equal(second.written, 0);
        assert.equal(second.skipped, 1, "已写 prompt 的段被跳过");
        assert.equal(f.state.generationCalls, 1, "二次运行没有再跑文本 LLM");
        assert.equal(f.state.ops.length, 1, "二次运行没有再发写回 op");
    } finally { await f.close(); }
});

test("编译存活：写入四字段进入投影指纹，经真画布 op 后保留 prompt/bindings/order/taskMode 与 productionClipProjection", async () => {
    const f = await fixture();
    try {
        await (f.p as any).runPrompts(EP, DRAMA, { forceRewrite: true });
        const op = f.state.ops[0] as any;
        for (const field of ["prompt", "referenceBindings", "referenceOrder", "taskMode"]) {
            assert.ok(CLIP_PROJECTION_FIELDS.includes(field as any), `${field} 应在 CLIP_PROJECTION_FIELDS`);
            assert.ok(!(H3_RUNTIME_SEGMENT_FIELDS as readonly string[]).includes(field), `${field} 不应是 H3 运行字段`);
        }

        const db = new BackendDatabase(":memory:");
        try {
            db.createCanvasProject({
                id: "p",
                nodes: [{
                    id: "h3-node-1", type: "minimax-h3:video",
                    metadata: { segments: [{ id: "cs-1", prompt: OLD_PROMPT, productionClipProjection: { targetId: "seg-1", fieldHashes: {} } }] },
                }],
                connections: [],
            });
            const receipt = db.applyCanvasProjectOperations("p", undefined, [{
                type: "update_h3_segment", nodeId: "h3-node-1", segmentId: "cs-1", patch: op.patch, patchDelete: op.patchDelete,
            }], { operationId: "prompts-write" });
            const saved = ((receipt.project.nodes as any[])[0].metadata.segments as any[])[0];
            assert.equal(saved.prompt, ALIGNED_PROMPT);
            assert.deepEqual(saved.referenceBindings, op.patch.referenceBindings);
            assert.deepEqual(saved.referenceOrder, op.patch.referenceOrder);
            assert.equal(saved.taskMode, "ref2va");
            assert.ok(saved.productionClipProjection, "productionClipProjection 不被写回冲掉");

            const before = clipInputHash({ ...saved, prompt: OLD_PROMPT, referenceBindings: [], referenceOrder: [], taskMode: "t2v" });
            const after = clipInputHash(saved);
            assert.notEqual(before, after, "四字段变化会改变投影指纹 → 编译需要发 op");
            assert.equal(clipInputHash(structuredClone(saved)), after, "内容不变时指纹稳定 → 编译不发重复 op");
        } finally { db.close(); }
    } finally { await f.close(); }
});

test("rewritePrompts 选段：onlyIndexes 只写指定段，其余不动", async () => {
    const f = await fixture();
    try {
        // fixture 只有 1 段（index 0）；指定只写 index 5 → 没有段被写，runPrompts 抛 NOTHING_WRITTEN
        let threw = false;
        try { await f.p.rewritePrompts(EP, [5]); } catch (e) { threw = String(e).includes("NOTHING_WRITTEN"); }
        assert.ok(threw, "选段全落空时抛出 PROMPTS_NOTHING_WRITTEN");
        assert.equal(f.state.generationCalls, 0, "被过滤掉的段不跑 LLM");
        assert.equal(f.state.ops.length, 0, "不写回画布");
    } finally { await f.close(); }
});

test("rewritePrompts：缺少全剧图片模型不影响独立文本重写，且保持暂停", async () => {
    const f = await fixture(undefined, "");
    try {
        f.p.pause(DRAMA, "manual");
        f.p.store.enqueue({ id: "j-assets", dramaId: DRAMA, episodeId: EP, kind: "assets", stage: "assets", dedupeKey: "dk-assets" });
        assert.equal((await f.p.rewritePrompts(EP)).written, 1);
        assert.equal(f.p.store.get(DRAMA)?.status, "paused");
        assert.equal((f.p.store as any).db.prepare("SELECT pause_reason FROM drama_pipelines WHERE drama_id=?").get(DRAMA).pause_reason, "manual");
        assert.equal(f.state.generationCalls, 1);
        assert.equal(f.state.ops.length, 1);
    } finally { await f.close(); }
});

test("rewritePrompts：显式重写通过模型门禁后保留暂停状态，不重置已失败的出片作业", async () => {
    const f = await fixture();
    try {
        // 模拟「手动暂停」+ 带旧提示词生成的下游作业（video/render 已 failed、script/assets 已 succeeded）
        f.p.pause(DRAMA, "manual");
        // 用 store 直接准备作业（dedupe_key 幂等）；视频/渲染作业模拟「旧提示词已 failed」
        f.p.store.enqueue({ id: "j-script", dramaId: DRAMA, episodeId: EP, kind: "script", stage: "script", dedupeKey: "dk-script" });
        f.p.store.enqueue({ id: "j-assets", dramaId: DRAMA, episodeId: EP, kind: "assets", stage: "assets", dedupeKey: "dk-assets" });
        f.p.store.enqueue({ id: "j-video", dramaId: DRAMA, episodeId: EP, kind: "video", stage: "video", dedupeKey: "dk-video" });
        f.p.store.enqueue({ id: "j-render", dramaId: DRAMA, episodeId: EP, kind: "render", stage: "render", dedupeKey: "dk-render" });
        const db = (f.p.store as any).db;
        for (const id of ["j-video", "j-render"]) {
            db.prepare("UPDATE drama_pipeline_jobs SET status='failed', attempt=5, error='old prompt' WHERE id=?").run(id);
        }

        const result = await f.p.rewritePrompts(EP);
        assert.equal(result.written, 1, "即使处于暂停态，显式重写也能完成");
        assert.equal(f.p.store.get(DRAMA)?.status, "paused");
        const pausedRow = (f.p.store as any).db.prepare("SELECT pause_reason FROM drama_pipelines WHERE drama_id=?").get(DRAMA);
        assert.equal(pausedRow?.pause_reason, "manual", "单独重写不得清理暂停原因");
        const byId = (id: string) => f.p.store.job(id)!;
        assert.equal(byId("j-video").status, "failed", "重写不重置失败的出片作业");
        assert.equal(byId("j-video").attempt, 5, "视频作业 attempt 不被重置");
        assert.equal(byId("j-render").status, "failed", "渲染作业同样不被唤醒");
    } finally { await f.close(); }
});


test("stop waits until real in-flight scheduler reads and their SQLite cleanup finish", async () => {
    const f = await fixture();
    let enterBudget!: () => void, releaseBudget!: () => void;
    const budgetEntered = new Promise<void>(resolve => { enterBudget = resolve; });
    const budgetBlocked = new Promise<void>(resolve => { releaseBudget = resolve; });
    let enterListing!: () => void, releaseListing!: () => void;
    const listingEntered = new Promise<void>(resolve => { enterListing = resolve; });
    const listingBlocked = new Promise<void>(resolve => { releaseListing = resolve; });
    f.state.beforeReply = async url => {
        if (url === "/generation-logs") { enterBudget(); await budgetBlocked; }
        if (url === `/drama/projects/${DRAMA}/episodes`) { enterListing(); await listingBlocked; }
    };
    f.p.store.upsert({ dramaId: DRAMA, status: "running" });
    f.p.wake(DRAMA);
    try {
        await Promise.all([budgetEntered, listingEntered]);
        let closed = false;
        const stopping = Promise.resolve(f.p.stop()).then(() => { closed = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(closed, false, "stop must not signal safe DB closure while the scheduler owns a lease or an HTTP read");
        releaseListing();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(closed, false, "independent budget reconciliation also owns the database until its cleanup");
        releaseBudget();
        await stopping;
        assert.equal(f.p.store.get(DRAMA)?.lease_token, null, "the active scheduler releases its precise lease before close");
        assert.equal(f.state.generationCalls, 0, "shutdown does not start new generation work");
    } finally {
        releaseListing();
        releaseBudget();
        await f.close();
    }
});

test("shutdown returns a bound video to exact receipt observation without waiting for remote generation", async () => {
    const f = await fixture();
    try {
        f.p.store.upsert({ dramaId: DRAMA, status: "running" });
        f.p.store.enqueue({ id: "job-video", dramaId: DRAMA, episodeId: EP, kind: "segment_video", stage: "segment_video", dedupeKey: "shutdown-video" });
        const job = f.p.store.claimById("job-video")!;
        const p = f.p as any;
        let entered!: () => void;
        const polling = new Promise<void>(resolve => { entered = resolve; });
        let unblock!: () => void;
        const blocked = new Promise<void>(resolve => { unblock = resolve; });
        p.request = async (method: string, url: string) => {
            assert.equal(method, "GET");
            assert.equal(url, "/tasks/original-remote");
            entered();
            await blocked;
            return { task: { id: "original-remote", status: "running" } };
        };
        p.execute = async () => {
            f.p.store.markRunning(job.id, "original-remote");
            return p.waitTask("original-remote", false, DRAMA, f.p.store.job(job.id));
        };
        // No generation is submitted: this is the original bound remote receipt.
        p.launchJob(f.p.store.get(DRAMA), job);
        await polling;
        const stopped = f.p.stop();
        unblock();
        await stopped;
        assert.equal(f.p.store.job(job.id)?.status, "running");
        assert.equal(f.p.store.job(job.id)?.task_id, "original-remote");
        assert.equal(f.p.store.jobPayload(f.p.store.job(job.id)!).awaitingObservationForTaskId, "original-remote");
        assert.equal(f.p.wakeForTask("original-remote"), false, "stopped pipeline does not read or wake the store");
        assert.equal(f.state.generationCalls, 0);
    } finally {
        await f.close();
    }
});

test("required image overflow refuses writer before any generation call and preserves all references", async () => {
    const f = await fixture(undefined, "fixture", director => {
        for (let i=0;i<8;i++) {
            const id="extra-prop-"+i;
            director.source.asset_plan.push({id,kind:"prop",asset_name:id});
            director.assets[id]={storageKey:"image:"+id};
            director.shotInputs["shot-1"].assetIds.push(id);
        }
    });
    try {
        await assert.rejects(()=> (f.p as any).runPrompts(EP, DRAMA,{forceRewrite:true}), /REFERENCE_BINDINGS_OVER_LIMIT: 第 1 段需要 11 张/);
        assert.equal(f.state.generationCalls,0);
        assert.equal(f.state.ops.length,0);
    } finally { await f.close(); }
});
test("one missing required image must not be ignored because other pictures exist", async () => {
    const f = await fixture(undefined, "fixture", director => { delete director.assets.ASSET_PROP; });
    try {
        await assert.rejects(()=> (f.p as any).runPrompts(EP, DRAMA,{forceRewrite:true}), /REFERENCE_BINDINGS_MISSING: 第 1 段缺少.*ASSET_PROP/);
        assert.equal(f.state.generationCalls,0);
        assert.equal(f.state.ops.length,0);
    } finally { await f.close(); }
});

 test("fixed two-image workflow rejects three required pictures before any text generation",async()=>{
    const f=await fixture(undefined,"fixture",undefined,2);
    try {await assert.rejects(()=> (f.p as any).runPrompts(EP,DRAMA,{forceRewrite:true}),/需要 3 张参考图（可用 2 张）/);assert.equal(f.state.generationCalls,0);assert.equal(f.state.ops.length,0);}
    finally{await f.close();}
 });

test("dynamic union upper bound stops writer before text generation; incomplete proof is advisory only",async()=>{
    const f=await fixture(undefined,"fixture",undefined,{dynamicBounds:[1,2]});
    try {
        await assert.rejects(()=> (f.p as any).runPrompts(EP,DRAMA,{forceRewrite:true}),/需要 3 张参考图（可用 2 张）/);
        assert.equal(f.state.generationCalls,0);
        assert.equal(f.state.ops.length,0);
    } finally{await f.close();}
    for(const budget of [{dynamicBounds:[1,4]},{dynamicBounds:[1,2],incomplete:true}]){
        const g=await fixture(undefined,"fixture",undefined,budget);
        try {
            const result=await (g.p as any).runPrompts(EP,DRAMA,{forceRewrite:true});
            assert.equal(result.written,1);
            assert.equal(g.state.generationCalls,1);
        } finally{await g.close();}
    }
});

test("one picture dynamic zero-capacity stops before writer; fixed multi zero does not prove single route",async()=>{
    const onlyScene=(director:any)=>{
        director.source.shots[0].characters=[];
        director.shotInputs["shot-1"].assetIds=[];
        director.source.utterances=[];
    };
    const f=await fixture(undefined,"fixture",onlyScene,{dynamicBounds:[0]});
    try {
        await assert.rejects(()=> (f.p as any).runPrompts(EP,DRAMA,{forceRewrite:true}),/需要 1 张参考图（可用 0 张）/);
        assert.equal(f.state.generationCalls,0);
        assert.equal(f.state.ops.length,0);
    } finally{await f.close();}
    const fixed=await fixture(undefined,"fixture",onlyScene,0);
    try {
        // The fixture's writer is still offered the one reference; the multi
        // route's zero slots must not block the unrelated single-ref route.
        try { await (fixed.p as any).runPrompts(EP,DRAMA,{forceRewrite:true}); } catch (e) {
            assert.doesNotMatch(String(e),/REFERENCE_BINDINGS_OVER_LIMIT/);
        }
        assert.equal(fixed.state.generationCalls,1);
    } finally{await fixed.close();}
});

test("formal environment and prop images remain exact in prompt writer and canvas writeback", async () => {
    const f = await fixture(undefined, "fixture", director => {
        const scene = { id: "SCENE", kind: "scene", entityRef: { kind: "scene", id: "ENV_NIGHT" }, pictureBindings: [
            { id: "scene-detail", assetId: "ASSET_SCENE", sourceNode: { nodeId: "scene-node" }, provides: ["environment"],
              selection: { mode: "selected_result", resultId: "image:scene-shot-specific" } },
        ] };
        const prop = { id: "PROP", kind: "prop", entityRef: { kind: "asset", id: "ASSET_PROP" }, pictureBindings: [
            { id: "prop-detail", assetId: "ASSET_PROP", sourceNode: { nodeId: "prop-node" }, provides: ["prop"],
              selection: { mode: "selected_result", resultId: "image:prop-shot-specific" } },
        ] };
        director.source.subject_registry = [scene, prop];
        director.source.shots[0].subject_usages = [
            { subjectId: "SCENE", presentation: "state_context", referencePurpose: ["environment"], pictureBindingIds: ["scene-detail"] },
            { subjectId: "PROP", presentation: "visible", referencePurpose: ["prop"], pictureBindingIds: ["prop-detail"] },
        ];
    });
    try {
        const result = await (f.p as any).runPrompts(EP, DRAMA, { forceRewrite: true });
        assert.equal(result.written, 1);
        assert.equal(f.state.generationCalls, 1);
        const refs = f.state.ops[0].patch.referenceBindings as any[];
        assert.deepEqual(refs.map(row => [row.role, row.storageKey, row.pictureBindingId]), [
            ["scene", "image:scene-shot-specific", "scene-detail"],
            ["character_identity", "image:char-jia", undefined],
            ["prop", "image:prop-shot-specific", "prop-detail"],
        ]);
    } finally { await f.close(); }
});
