import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readEpisodeStoryBeats } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";
import { PipelineStore } from "../drama/pipeline-store.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { startServer } from "../server.js";
import { registerDramaScriptRoutes } from "./drama-planning-routes.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";

async function storyBeatsFixture(t: TestContext) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "episode-story-beats-"));
    const oldToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    const db = new BackendDatabase(path.join(dir, "runtime.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "剧目", isDrama: true, createdAt: new Date().toISOString() });
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
    const { app, stores, events } = startServer(db, config);
    const service = new EpisodeProductionService(db, undefined, dir, false, () => assert.fail("beats must never check an engine"));
    registerDramaProductionRoutes(app, service);
    let onProposalRequest: (() => void) | undefined;
    app.post("/drama/episodes/ep/script-proposal", (_req, _res, next) => { onProposalRequest?.(); next(); });
    registerDramaScriptRoutes(app, db, stores, undefined, events);
    let calls = 0;
    let modelGate: (() => Promise<void>) | undefined;
    app.post("/model/v1/chat/completions", async (_req, res) => {
        calls++;
        const gate = modelGate; modelGate = undefined;
        await gate?.();
        res.json({ choices: [{ message: { content: "本集梗概：有人敲门。\n场1｜内景·楼梯｜夜｜信使停步。\n开场钩子：空屋铃响\n结尾悬念：楼梯消失" } }] });
    });
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    config.url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    // Model has its own localhost HTTP route. It never contacts an external provider.
    stores.settings.set("ai.config", { textModel: "mock", channels: [{ id: "loopback", apiFormat: "openai-chat",
        baseUrl: config.url + "/model", apiKey: "fixture", models: [{ name: "mock", capability: "text" }] }] });
    const routes = registerBackendMcpHttpRoutes(app, config);
    const client = new Client({ name: "story-beats-test", version: "1" });
    t.after(async () => {
        await client.close(); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close(); await fs.rm(dir, { recursive: true, force: true });
        if (oldToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = oldToken;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp")));
    const req = async (method: string, route: string, body?: unknown) => {
        const response = await fetch(config.url + route, { method, headers: { authorization: "Bearer fixture", "content-type": "application/json" },
            ...(body ? {body: JSON.stringify(body)} : {}) });
        return { status: response.status, json: await response.json() as any };
    };
    const mcp = async (name: string, args: Record<string, unknown>) => {
        const r: any = await client.callTool({ name, arguments: { kind: "episode", id: "ep", ...args } });
        assert.equal(r.isError, undefined, JSON.stringify(r.content)); return JSON.parse(r.content[0].text);
    };
    const created = await req("POST", "/drama/projects/drama/episodes", { id: "ep", episodeNumber: 1, title: "楼梯", synopsis: "夜里有人敲门。" });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const holdModel = () => {
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        modelGate = () => { entered.resolve(); return release.promise; };
        return { entered: entered.promise, release: () => { modelGate = undefined; release.resolve(); } };
    };
    return { db, service, req, mcp, client, events, url: config.url, count: () => calls, holdModel,
        nextProposalRequest: () => new Promise<void>(resolve => { onProposalRequest = () => { onProposalRequest = undefined; resolve(); }; }) };
}

test("新分集改编、SQLite 持久化、同 operationId 恢复和直接 MCP 编辑不依赖旧导演稿", async t => {
    const { db, service, req, mcp, count } = await storyBeatsFixture(t);
    const base = "/drama/episodes/ep", proposal = { operationId: "one-proposal", model: "mock" };
    // Simulate a transient DB write failure after the model answers. Candidate is retained and
    // no success receipt or beat revision is recorded until a retry really commits both.
    db.db.exec("CREATE TRIGGER fail_test_beats BEFORE INSERT ON episode_production_operations BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;");
    const pending = await req("POST", base + "/script-proposal", proposal);
    assert.equal(pending.status, 503, JSON.stringify(pending.json)); assert.equal(pending.json.storyBeatsSaved, false);
    assert.match(pending.json.text, /信使停步/); assert.equal(count(), 1);
    assert.equal(service.get("ep").draft.storyBeats, undefined);
    db.db.exec("DROP TRIGGER fail_test_beats");
    const completed = await req("POST", base + "/script-proposal", proposal);
    assert.equal(completed.status, 200, JSON.stringify(completed.json)); assert.equal(count(), 1);
    const saved = service.get("ep"), generated = { hook: "空屋铃响", cliffhanger: "楼梯消失" };
    assert.deepEqual(saved.draft.storyBeats, generated); assert.equal(saved.draft.director, undefined);
    assert.equal((await req("PATCH", base, { fullPlot: completed.json.text, synopsis: completed.json.synopsis })).status, 200);
    assert.deepEqual((await mcp("production_get_source", { sourceSection: "story_beats" })).production.source, generated);
    const edited = { hook: "新开场", cliffhanger: "" };
    await mcp("production_edit", { operationId: "old-wire-native-storage", ops: [{ type: "set_director_story_beats", ...edited }] });
    const replay = await req("POST", base + "/script-proposal", proposal);
    assert.equal(replay.status, 200); assert.equal(replay.json.replayed, true); assert.equal(count(), 1);
    assert.deepEqual(service.get("ep").draft.storyBeats, edited);
    const changed = await mcp("production_edit", { operationId: "new-wire-native-storage", ops: [
        { type: "upsert_scene", scene: { id: "stair", heading: "楼梯", location: "室内", timeOfDay: "夜", blocks: [{ id: "line", kind: "action", text: "信使停步。" }] } },
        { type: "set_episode_story_beats", ...generated }] });
    const v = await mcp("production_publish", { operationId: "publish-beats", stage: "script", expectedRevision: changed.production.revision });
    await mcp("production_edit", { operationId: "clear-beats", ops: [{ type: "set_episode_story_beats", hook: "", cliffhanger: "" }] });
    assert.deepEqual(service.version("ep", v.production.publishedVersion).snapshot.storyBeats, generated);
    assert.deepEqual(service.get("ep").published?.storyBeats, generated);
    assert.deepEqual(service.get("ep").draft.storyBeats, { hook: "", cliffhanger: "" });
    await mcp("production_restore", { version: v.production.publishedVersion, operationId: "restore-beats", expectedRevision: service.get("ep").revision });
    assert.deepEqual(service.get("ep").draft.storyBeats, generated);
    assert.equal((await req("POST", base + "/script-proposal", { ...proposal, instruction: "different" })).status, 409);
    assert.equal(count(), 1);
    // Pending retry after a newer edit must preserve the user's text, including an explicit clear.
    const stale = { ...proposal, operationId: "pending-before-edit" };
    db.db.exec("CREATE TRIGGER fail_again BEFORE INSERT ON episode_production_operations BEGIN SELECT RAISE(ABORT, 'again'); END;");
    assert.equal((await req("POST", base + "/script-proposal", stale)).status, 503);
    db.db.exec("DROP TRIGGER fail_again");
    await mcp("production_edit", { operationId: "keep-user-edit", ops: [{ type: "set_episode_story_beats", ...edited }] });
    const conflict = await req("POST", base + "/script-proposal", stale);
    assert.equal(conflict.status, 409); assert.match(conflict.json.error, /STORY_BEATS_CHANGED/); assert.equal(count(), 2);
    assert.deepEqual(service.get("ep").draft.storyBeats, edited);
});

test("改编首次等待期间经 MCP 清空剧情节点：保留明确清空和原候选，重试不重复生成", async t => {
    const { service, req, mcp, count, holdModel } = await storyBeatsFixture(t);
    const propose = () => req("POST", "/drama/episodes/ep/script-proposal", { operationId: "clear-during-model", model: "mock" });
    assert.equal(service.get("ep").draft.storyBeats, undefined);
    const gate = holdModel(), first = propose();
    try {
        await gate.entered;
        await mcp("production_edit", { operationId: "explicitly-clear", ops: [{ type: "set_episode_story_beats", hook: "", cliffhanger: "" }] });
    } finally { gate.release(); }
    const original = await first;
    assert.equal(original.status, 409, JSON.stringify(original.json));
    assert.match(original.json.error, /STORY_BEATS_CHANGED/); assert.equal(original.json.storyBeatsSaved, false);
    assert.equal(original.json.hook, "空屋铃响"); assert.equal(original.json.cliffhanger, "楼梯消失"); assert.match(original.json.text, /信使停步/);
    const afterClear = service.get("ep");
    assert.deepEqual(afterClear.draft.storyBeats, { hook: "", cliffhanger: "" });
    assert.deepEqual(await propose(), original); assert.equal(service.get("ep").revision, afterClear.revision);
    assert.equal(count(), 1);
});

test("改编期间独立设置与候选同时保留；并行重试共用一次模型调用，不同请求不能抢占操作号", async t => {
    const { service, req, mcp, count, holdModel, nextProposalRequest } = await storyBeatsFixture(t);
    const propose = (instruction?: string) => req("POST", "/drama/episodes/ep/script-proposal", { operationId: "one-running-proposal", model: "mock", instruction });
    const gate = holdModel(), first = propose();
    let duplicate: ReturnType<typeof propose>;
    try {
        await gate.entered;
        const duplicateEntered = nextProposalRequest(); duplicate = propose();
        await duplicateEntered;
        const conflicting = await propose("另一版");
        assert.equal(conflicting.status, 409); assert.match(conflicting.json.error, /SCRIPT_PROPOSAL_ID_REUSED/);
        await mcp("production_edit", { operationId: "independent-quota", ops: [{ type: "set_settings", patch: { imageQuota: 37 } }] });
    } finally { gate.release(); }
    const original = await first, repeated = await duplicate;
    assert.equal(original.status, 200, JSON.stringify(original.json));
    assert.deepEqual(repeated, { status: 200, json: { ...original.json, replayed: true } });
    assert.deepEqual(await propose(), repeated);
    const draft = service.get("ep").draft;
    assert.deepEqual(draft.storyBeats, { hook: "空屋铃响", cliffhanger: "楼梯消失" }); assert.equal(draft.settings.imageQuota, 37);
    assert.equal(count(), 1);
});

test("同步分场真实 HTTP 请求在模型返回前记录精确渠道与 operationId", async t => {
    const f = await storyBeatsFixture(t);
    const pipeline = new PipelineStore(f.db.db);
    const id = "drama:ep:script";
    pipeline.upsert({ dramaId: "drama", status: "running" });
    pipeline.enqueue({ id, dramaId: "drama", episodeId: "ep", kind: "script", stage: "script", dedupeKey: id });
    const claim = pipeline.claimById(id)!;
    assert.equal(pipeline.recordScriptExecution(claim, { phase: "proposal", operationId: "exact-operation", model: "mock", modelConfirmed: false }), true);
    const gate = f.holdModel();
    const request = f.req("POST", "/drama/episodes/ep/script-proposal", { operationId: "exact-operation", model: "mock" });
    try {
        await gate.entered;
        const live = pipeline.job(id)!;
        assert.equal(live.task_id, null);
        assert.deepEqual(pipeline.jobPayload(live).scriptExecution, {
            phase: "proposal", operationId: "exact-operation", model: "loopback::mock", modelConfirmed: true,
            attempt: live.attempt, startedAt: live.started_at, createdAt: live.created_at,
        });
        pipeline.recordScriptProposalProvider("drama", "ep", "unrelated-operation", "wrong");
        assert.equal((pipeline.jobPayload(pipeline.job(id)!).scriptExecution as any).model, "loopback::mock");
    } finally { gate.release(); }
    const completed = await request;
    assert.equal(completed.status, 200);
    assert.equal(completed.json.qualifiedModel, "loopback::mock");
    assert.equal(f.count(), 1);
});

test("改编等待期间保留手工微调的原文，哪怕仅增加换行", async t => {
    const { service, req, mcp, count, holdModel } = await storyBeatsFixture(t);
    const edit = (operationId: string, hook: string) => mcp("production_edit", { operationId,
        ops: [{ type: "set_director_story_beats", hook, cliffhanger: "旧悬念" }] });
    await edit("initial", "旧钩子");
    const gate = holdModel(), first = req("POST", "/drama/episodes/ep/script-proposal", { operationId: "manual-during-model", model: "mock" });
    try { await gate.entered; await edit("format-edit", "旧钩子\n"); } finally { gate.release(); }
    assert.equal((await first).status, 409);
    assert.deepEqual(service.get("ep").draft.storyBeats, { hook: "旧钩子\n", cliffhanger: "旧悬念" }); assert.equal(count(), 1);
});

test("历史已出片的稿件读旧字段；保存后根字段权威，已哈希的 H3 源、回执及已发布版本不变", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "old-episode-beats-"));
    const db = new BackendDatabase(path.join(dir, "old.sqlite"));
    t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama", name: "旧剧", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: "canvas", title: "旧画布", revision: 11, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "旧集", synopsis: "", canvasId: "canvas" });
    const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/version-compare-real.json", import.meta.url), "utf8"));
    const data = JSON.parse(fixture.versions[2].snapshotJson);
    const historical = { hook: data.director.source.hook, cliffhanger: data.director.source.cliffhanger };
    assert.ok(historical.hook && historical.cliffhanger);
    assert.ok(data.director.source.segments.length && data.director.artifacts.length);
    delete data.shots; delete data.scenes; delete data.clipGroups;
    const initial = JSON.stringify(data), now = new Date().toISOString();
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('ep',7,?,?,3,?)").run(initial, initial, now);
    const service = new EpisodeProductionService(db, undefined, dir, false, () => assert.fail("no engine for story planning"));
    const before = service.get("ep");
    assert.deepEqual(readEpisodeStoryBeats(before.draft), historical);
    const canvas = db.getCanvasProject("canvas");
    const saved = await service.edit("ep", { operationId: "historical-beats", ops: [{ type: "set_episode_story_beats", hook: "", cliffhanger: "新悬念" }] });
    assert.equal(saved.revision, 8);
    const after = service.get("ep");
    assert.deepEqual(readEpisodeStoryBeats(after.draft), {hook: "", cliffhanger: "新悬念"});
    assert.deepEqual(after.draft.director, before.draft.director);
    assert.deepEqual(after.published, before.published);
    assert.deepEqual(db.getCanvasProject("canvas"), canvas);
});

type StoryFixture = Awaited<ReturnType<typeof storyBeatsFixture>>;
async function parkGeneratedReview(f: StoryFixture, operationId: string) {
    const pipeline = new PipelineStore(f.db.db), jobId = "drama:ep:script";
    pipeline.upsert({ dramaId: "drama", status: "completed" });
    const priorJobs = [
        { id: jobId, kind: "script", stage: "script" },
        { id: "old-assets", kind: "assets", stage: "assets" },
        { id: "old-clip-prompt", kind: "segment_prompt", stage: "prompts" },
        { id: "old-clip-video", kind: "segment_video", stage: "video" },
        { id: "old-render", kind: "render", stage: "render" },
    ];
    for (const row of priorJobs) {
        assert.ok(pipeline.enqueue({ ...row, dramaId: "drama", episodeId: "ep", dedupeKey: row.id, payload: { oldArtifactId: row.id } }));
        assert.ok(pipeline.claimById(row.id));
        pipeline.succeed(row.id, { oldArtifactId: row.id });
    }
    const prior = priorJobs.map(row => pipeline.job(row.id)!);
    const previousProduction = f.service.get("ep");
    await f.req("PATCH", "/drama/episodes/ep", { synopsis: "原梗概", fullPlot: "原分场" });
    assert.equal(pipeline.admitManualRescript("drama", "ep", 1, {}).jobId, jobId);
    assert.ok(pipeline.claimById(jobId));
    const proposal = { operationId, model: "mock" }, gate = f.holdModel();
    const propose = () => f.req("POST", "/drama/episodes/ep/script-proposal", proposal);
    const request = propose();
    try {
        await gate.entered;
        await f.mcp("production_edit", { operationId: "beats-edited-during-" + operationId,
            ops: [{ type: "set_episode_story_beats", hook: "用户新开场", cliffhanger: "用户新悬念" }] });
    } finally { gate.release(); }
    const result = await request;
    assert.equal(result.status, 409, JSON.stringify(result.json));
    assert.equal(result.json.code, "STORY_BEATS_CHANGED");
    assert.equal(result.json.operationId, operationId);
    // Parking is normally performed by the pipeline caller only after its own
    // typed 409 validation; here exercise the real store transition and HTTP API.
    pipeline.awaitScriptProposalReview(jobId, operationId);
    const reviewUrl = "/drama/episodes/ep/script-proposal-review/" + encodeURIComponent(jobId);
    return { pipeline, jobId, prior, previousProduction, reviewUrl, propose, result };
}

test("真实 HTTP 分场候选采纳：授权/身份/CAS/原作业及成片回执保留，原操作重试不能自动重拆或复活剧情节点", async t => {
    const f = await storyBeatsFixture(t);
    const { pipeline, jobId, prior, reviewUrl, propose, result } = await parkGeneratedReview(f, "review-apply");
    const currentProduction = f.service.get("ep");
    const unauth = await fetch(f.url + reviewUrl);
    assert.equal(unauth.status, 401);
    const created = await f.req("POST", "/drama/projects/drama/episodes", { id: "other", episodeNumber: 2, title: "另集", synopsis: "另集" });
    assert.equal(created.status, 201);
    assert.equal((await f.req("GET", reviewUrl.replace("/ep/", "/other/"))).status, 404);
    const inspected = await f.req("GET", reviewUrl);
    assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
    assert.equal(inspected.json.operationId, "review-apply");
    assert.equal(inspected.json.jobId, jobId);
    assert.deepEqual(inspected.json.current, { fullPlot: "原分场", synopsis: "原梗概" });
    assert.deepEqual(inspected.json.candidate, { text: result.json.text, synopsis: result.json.synopsis,
        hook: "空屋铃响", cliffhanger: "楼梯消失" });
    const body = { operationId: inspected.json.operationId, reviewToken: inspected.json.reviewToken, decision: "apply" };
    assert.equal((await f.req("POST", reviewUrl.replace("/ep/", "/other/"), body)).status, 404);
    assert.equal((await f.req("POST", reviewUrl, { ...body, operationId: "arbitrary-receipt" })).status, 409);
    assert.equal((await f.req("POST", reviewUrl, { ...body, fullPlot: "伪造候选" })).status, 400);
    // Concurrent another script row or a changed script must invalidate the stale decision.
    assert.ok(pipeline.enqueue({ id: "foreign-live-script", dramaId: "drama", episodeId: "ep",
        kind: "script", stage: "script", dedupeKey: "foreign-live-script" }));
    assert.equal((await f.req("POST", reviewUrl, body)).status, 409);
    f.db.db.prepare("DELETE FROM drama_pipeline_jobs WHERE id=?").run("foreign-live-script");
    await f.req("PATCH", "/drama/episodes/ep", { fullPlot: "更新后的人工分场" });
    const stale = await f.req("POST", reviewUrl, body);
    assert.equal(stale.status, 409); assert.equal(stale.json.code, "SCRIPT_REVIEW_STALE");
    assert.equal(f.db.getDramaEpisode("ep")?.fullPlot, "更新后的人工分场");
    const refreshed = await f.req("GET", reviewUrl);
    assert.equal(refreshed.status, 200); assert.notEqual(refreshed.json.reviewToken, body.reviewToken);
    const chosen = { ...body, reviewToken: refreshed.json.reviewToken };
    const reviewMcp = await f.client.callTool({name:"drama_get_script_review",arguments:{episodeId:"ep",jobId}});
    assert.equal(reviewMcp.isError,undefined);
    const modelRead=JSON.parse(String((reviewMcp.content as any[])[0].text));
    assert.equal(modelRead.reviewToken,refreshed.json.reviewToken);
    assert.deepEqual(modelRead.candidate,refreshed.json.candidate);
    const staleMcp = await f.client.callTool({name:"drama_resolve_script_review",arguments:{episodeId:"ep",jobId,...body}});
    assert.equal(staleMcp.isError,true);
    assert.equal(JSON.parse(String((staleMcp.content as any[])[0].text)).error.code,"SCRIPT_REVIEW_STALE");
    const applied = await f.client.callTool({name:"drama_resolve_script_review",arguments:{episodeId:"ep",jobId,...chosen}});
    assert.equal(applied.isError,undefined,JSON.stringify(applied.content));
    assert.equal(f.db.getDramaEpisode("ep")?.fullPlot, result.json.text.trim());
    assert.equal(f.db.getDramaEpisode("ep")?.synopsis, result.json.synopsis.trim() || result.json.text.trim());
    assert.deepEqual(f.service.get("ep"), currentProduction);
    assert.deepEqual(prior.map(row => pipeline.job(row.id)), prior);
    assert.equal(pipeline.get("drama")?.status, "completed");
    // Repeating the same decision is idempotent even after later manual script edits.
    await f.req("PATCH", "/drama/episodes/ep", { fullPlot: "采纳后再次手工编辑" });
    const replay = await f.req("POST", reviewUrl, chosen);
    assert.equal(replay.status, 200); assert.equal(replay.json.replayed, true);
    assert.equal(f.db.getDramaEpisode("ep")?.fullPlot, "采纳后再次手工编辑");
    assert.equal((await f.req("POST", reviewUrl, { ...chosen, decision: "decline" })).status, 409);
    const originalAgain = await propose();
    assert.equal(originalAgain.status, 409);
    assert.equal(originalAgain.json.code, "SCRIPT_REVIEW_RESOLVED");
    assert.equal(f.count(), 1);
    assert.deepEqual(f.service.get("ep"), currentProduction);
});

test("候选放弃和写失败原子回滚：恢复原稿及原作业，不重跑模型；冲突后即使剧情节点恢复原值也不能自动保存候选", async t => {
    const f = await storyBeatsFixture(t);
    // Native baseline is explicit empty fields, so it can be exactly restored.
    await f.mcp("production_edit", { operationId: "baseline-empty", ops: [{ type: "set_episode_story_beats", hook: "", cliffhanger: "" }] });
    const { pipeline, jobId, prior, reviewUrl, propose } = await parkGeneratedReview(f, "review-decline");
    await f.mcp("production_edit", { operationId: "restore-exact-beats-baseline",
        ops: [{ type: "set_episode_story_beats", hook: "", cliffhanger: "" }] });
    const originalAgain = await propose();
    assert.equal(originalAgain.status, 409); assert.equal(originalAgain.json.code, "STORY_BEATS_CHANGED");
    assert.deepEqual(f.service.get("ep").draft.storyBeats, { hook: "", cliffhanger: "" });
    const currentProduction = f.service.get("ep"), currentEpisode = f.db.getDramaEpisode("ep");
    const inspected = await f.req("GET", reviewUrl);
    const body = { operationId: inspected.json.operationId, reviewToken: inspected.json.reviewToken, decision: "decline" };
    // Force job-release failure *after* receipt and potential script writes.
    const parked = pipeline.job(jobId);
    f.db.db.exec("CREATE TRIGGER block_review_release BEFORE UPDATE ON drama_pipeline_jobs WHEN OLD.status='awaiting_review' BEGIN SELECT RAISE(ABORT,'fixture release failure'); END;");
    const failed = await f.req("POST", reviewUrl, { ...body, decision: "apply" });
    assert.equal(failed.status, 503, JSON.stringify(failed.json));
    assert.deepEqual(f.db.getDramaEpisode("ep"), currentEpisode);
    assert.deepEqual(pipeline.job(jobId), parked);
    assert.deepEqual((await f.req("GET", reviewUrl)).json, inspected.json);
    f.db.db.exec("DROP TRIGGER block_review_release");
    const declined = await f.req("POST", reviewUrl, body);
    assert.equal(declined.status, 200, JSON.stringify(declined.json));
    assert.deepEqual(f.db.getDramaEpisode("ep"), currentEpisode);
    assert.deepEqual(prior.map(row => pipeline.job(row.id)), prior);
    assert.deepEqual(f.service.get("ep"), currentProduction);
    assert.equal((await propose()).json.code, "SCRIPT_REVIEW_RESOLVED");
    assert.equal((await f.req("POST", reviewUrl, body)).json.replayed, true);
    assert.equal((await f.req("POST", reviewUrl, { ...body, decision: "apply" })).status, 409);
    assert.equal(f.count(), 1);
});
