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
    const { app, stores } = startServer(db, config);
    const service = new EpisodeProductionService(db, undefined, dir, false, () => assert.fail("beats must never check an engine"));
    registerDramaProductionRoutes(app, service);
    let onProposalRequest: (() => void) | undefined;
    app.post("/drama/episodes/ep/script-proposal", (_req, _res, next) => { onProposalRequest?.(); next(); });
    registerDramaScriptRoutes(app, db, stores);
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
    return { db, service, req, mcp, count: () => calls, holdModel,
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
