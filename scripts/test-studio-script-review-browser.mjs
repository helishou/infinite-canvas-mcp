import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-script-review-browser-"));
process.env.INFINITE_CANVAS_DATA_DIR = directory;
process.env.INFINITE_CANVAS_ACHENG_HOME = path.join(directory, "no-legacy-runtime");
process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
process.env.CANVAS_TEST_VITE_CACHE = path.join(directory, "vite-cache");
const requireBackend = createRequire(path.join(root, "backend", "package.json"));
(await import(pathToFileURL(requireBackend.resolve("tsx/esm/api")).href)).register();
const loadBackend = module => import(pathToFileURL(requireBackend.resolve(module)).href);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, description, ms = 30000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        const result = await fn();
        if (result) return result;
        await pause(150);
    }
    assert.fail("Timed out: " + description);
}
const expected = {
    candidateSummary: "候选梗概：月色从窗边移向楼梯。",
    candidateScene: "候选分场：信使看见灯光移动。",
    candidateHook: "候选钩子：空屋铃响",
    candidateCliff: "候选悬念：台阶消失",
    oldSynopsis: "原本梗概：信使停在楼梯。",
    oldPlot: "原本分场：信使停步。",
    oldShot: "人工镜头：信使停在楼梯边。",
    manualBeats: { hook: "人工新钩子：敲门声", cliffhanger: "" },
};
const fakeModel = [
    "本集梗概：" + expected.candidateSummary,
    "场1｜内景·楼梯｜夜｜" + expected.candidateScene,
    "开场钩子：" + expected.candidateHook,
    "结尾悬念：" + expected.candidateCliff,
].join("\n");

let db, pipelineStore, pipeline, backendServer, vite, browser, mcp, mcpRoutes, gate;
let modelCalls = 0, mediaCalls = 0, splitCalls = 0, page;
try {
    const [
        { BackendDatabase }, { startServer }, { EpisodeProductionService }, { EpisodeProductionRunner },
        { registerDramaProductionRoutes }, planning, { registerDramaSourceChapterRoutes },
        { registerDramaPipelineRoutes }, { DramaPipeline }, { PipelineStore },
        { registerBackendMcpHttpRoutes }, { h3Prompt },
    ] = await Promise.all([
        import("../backend/src/db.ts"), import("../backend/src/server.ts"),
        import("../backend/src/drama/production.ts"), import("../backend/src/drama/production-runner.ts"),
        import("../backend/src/server/drama-production-routes.ts"), import("../backend/src/server/drama-planning-routes.ts"),
        import("../backend/src/server/drama-source-chapter-routes.ts"), import("../backend/src/server/drama-pipeline-routes.ts"),
        import("../backend/src/drama/pipeline.ts"), import("../backend/src/drama/pipeline-store.ts"),
        import("../backend/src/mcp.ts"), import("../backend/tests/h3-prompt.ts"),
    ]);
    const { Client } = await loadBackend("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await loadBackend("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const file = path.join(directory, "runtime.sqlite");
    db = new BackendDatabase(file);
    const origins = [];
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins };
    const { app, stores, events } = startServer(db, config);
    const service = new EpisodeProductionService(db, events, directory);
    const runner = new EpisodeProductionRunner(service, stores, { start() { mediaCalls++; throw new Error("No paid or GPU generation permitted in script review"); } });
    planning.registerDramaPlanningRoutes(app, db, stores);
    planning.registerDramaPlanningStateRoutes(app, db);
    planning.registerDramaStageRoutes(app, db, stores);
    planning.registerDramaScriptRoutes(app, db, stores, "/drama/episodes/:episodeId", events);
    registerDramaSourceChapterRoutes(app, db);
    registerDramaProductionRoutes(app, service, runner);
    app.post("/mock/v1/chat/completions", async (_req, res) => {
        modelCalls++;
        const current = gate;
        if (!current) return void res.status(500).json({ error: "Unexpected extra model request" });
        gate = undefined;
        current.entered.resolve();
        await current.release.promise;
        res.json({ choices: [{ message: { content: fakeModel } }] });
    });
    app.post("/canvas/generation", (_req, res) => {
        splitCalls++;
        res.status(500).json({ ok: false, error: "Neither storyboard splitting nor media generation is authorized by candidate review" });
    });
    backendServer = app.listen(0, "127.0.0.1");
    await once(backendServer, "listening");
    config.url = "http://127.0.0.1:" + backendServer.address().port;
    stores.settings.set("ai.config", { textModel: "mock", channels: [{
        id: "loopback", apiFormat: "openai-chat", baseUrl: config.url + "/mock",
        apiKey: "fixture", models: [{ name: "mock", capability: "text" }],
    }] });
    db.setSetting("plugin:minimax-h3:defaults:v1", { modelName: "mock-h3", selectedVideoModel: "mock-h3" });
    pipelineStore = new PipelineStore(file);
    pipeline = new DramaPipeline({ store: pipelineStore, token: "fixture", baseUrl: config.url,
        settings: stores.settings, events, resolveTextModel: () => "mock" });
    registerDramaPipelineRoutes(app, pipeline, db);
    mcpRoutes = registerBackendMcpHttpRoutes(app, config);
    mcp = new Client({ name: "studio-script-review-fixture", version: "1" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp")));
    const edit = async (episodeId, request) => {
        const response = await mcp.callTool({ name: "production_edit", arguments: { kind: "episode", id: episodeId, ...request } });
        assert.notEqual(response.isError, true, JSON.stringify(response.content));
        return JSON.parse(response.content[0].text);
    };
    const seedJob = (dramaId, episodeId, stage, payload = {}) => {
        const id = episodeId ? `${dramaId}:${episodeId}:${stage}` : `${dramaId}::${stage}`;
        assert.equal(pipelineStore.enqueue({ id, dramaId, episodeId, kind: stage, stage, dedupeKey: id,
            label: stage === "script" ? "第1集 · 改编拆镜" : stage, payload }), true);
        const claimed = pipelineStore.claimById(id);
        assert.ok(claimed);
        pipelineStore.succeed(id, { historical: true, fixture: stage });
        return id;
    };
    const seed = async decision => {
        const dramaId = "drama-" + decision, episodeId = "ep-" + decision;
        db.upsertCanvasFolder({ id: dramaId, name: "独立审核剧目-" + decision, isDrama: true, createdAt: new Date().toISOString() });
        db.upsertDramaEpisode({ id: episodeId, dramaId, episodeNumber: 1, title: "楼梯",
            synopsis: expected.oldSynopsis, fullPlot: expected.oldPlot, sourceText: "场景：楼梯\n信使停步。" });
        await service.edit(episodeId, { operationId: "init-" + decision, ops: [{ type: "initialize_director_from_demand" }] });
        const source = service.get(episodeId).draft.director.source;
        const scene = source.script_scenes[0], sceneId = String(scene.scene_id || scene.id);
        const shotId = "SHOT1", segmentId = "SEG1";
        await service.edit(episodeId, { operationId: "split-" + decision, ops: [{ type: "replace_director_scene_storyboard",
            sceneId: scene.id, shots: [{ id: shotId, scene_id: sceneId, source_scene_id: scene.id, timeline_id: "main",
                story_order: 0, duration_frames: 120, visual: expected.oldShot, camera: { description: "Static", framing: "WS",
                    editorial_reason: "Establish the stairs" } }],
            segments: [{ id: segmentId, shot_ids: [shotId], mode: "T2VA" }],
            shotInputs: { [shotId]: { keyframePolicy: "none", assetIds: [] } } },
            { type: "set_episode_story_beats", hook: "旧钩子", cliffhanger: "旧悬念" }] });
        await runner.prepareTargets(episodeId, service.get(episodeId).revision, ["segment:" + segmentId], "prepare-" + decision);
        await service.edit(episodeId, { operationId: "prompt-" + decision, ops: [{ type: "set_director_clip_prompt", shotId,
            prompt: h3Prompt(expected.oldShot), confirmed: true }] });
        const canvasId = service.episodeInfo(episodeId).canvasId;
        assert.ok(canvasId);
        const canvas = db.getCanvasProject(canvasId);
        assert.ok(canvas.nodes.some(n => n.metadata?.segments?.length), "Seed contains a real H3 clip");
        pipelineStore.upsert({ dramaId, status: decision === "apply" ? "paused" : "completed",
            ...(decision === "apply" ? { pauseReason: "manual fixture pause" } : {}), reviewMode: "every", mediaMode: "manual" });
        seedJob(dramaId, null, "bible");
        seedJob(dramaId, null, "plan");
        const jobId = seedJob(dramaId, episodeId, "script", { episodeId, episodeNumber: 1 });
        for (const stage of ["assets", "prompts", "video", "render", "segment_prompt", "segment_video"]) {
            seedJob(dramaId, episodeId, stage, { episodeId, episodeNumber: 1, ...(stage.startsWith("segment_") ? { segmentId, segmentIndex: 0 } : {}) });
        }
        return { dramaId, episodeId, jobId, canvasId };
    };
    const cases = {};
    for (const decision of ["decline", "apply"]) cases[decision] = await seed(decision);
    process.env.CANVAS_TEST_BACKEND = config.url;
    const webRequire = createRequire(path.join(root, "web", "package.json"));
    const { createServer } = await import(pathToFileURL(webRequire.resolve("vite")).href);
    vite = await createServer({ root: path.join(root, "web"), configFile: path.join(root, "web", "vite.config.ts"),
        server: { port: 0, host: "127.0.0.1" }, cacheDir: process.env.CANVAS_TEST_VITE_CACHE, optimizeDeps: { entries: ["index.html"] } });
    await vite.listen();
    const webUrl = "http://127.0.0.1:" + vite.httpServer.address().port;
    origins.push(webUrl);
    browser = await chromium.launch({ headless: true,
        ...(process.env.CANVAS_TEST_CHROMIUM ? { executablePath: process.env.CANVAS_TEST_CHROMIUM } : {}) });
    pipeline.startLoop();

    for (const decision of ["decline", "apply"]) {
        const item = cases[decision];
        const context = await browser.newContext({ viewport: decision === "apply" ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
        await context.route("**/*", route => {
            const url = new URL(route.request().url());
            return [new URL(webUrl).origin, new URL(config.url).origin].includes(url.origin) ? route.continue() : route.abort();
        });
        await context.addInitScript(({ backendUrl, theme }) => {
            sessionStorage.setItem("backend-connection", JSON.stringify({ url: backendUrl, token: "fixture" }));
            localStorage.setItem("backend-url", backendUrl);
            localStorage.setItem("backend-token", "fixture");
            localStorage.setItem("infinite-canvas:theme_store", JSON.stringify({ state: { theme }, version: 0 }));
        }, { backendUrl: config.url, theme: decision === "apply" ? "dark" : "light" });
        page = await context.newPage();
        page.setDefaultTimeout(30000);
        const pageErrors = [], successClaims = [], resolutions = [], globalResumes = [];
        page.on("pageerror", e => pageErrors.push(e.message));
        page.on("request", request => {
            if (request.method() === "POST" && request.url().includes("/script-proposal-review/")) resolutions.push(request.postDataJSON());
            if (request.method() === "POST" && request.url().endsWith("/pipeline/resume")) globalResumes.push(request.url());
        });
        await page.goto(`${webUrl}/drama-studio?dramaId=${item.dramaId}&episodeId=${item.episodeId}&workspace=story`, { waitUntil: "domcontentloaded" });
        const panel = page.locator('[data-studio-panel="script"]');
        await panel.waitFor({ timeout: 90000 });
        await panel.getByRole("button", { name: "重新改编", exact: true }).waitFor();
        await page.evaluate(() => {
            window.__scriptReviewMessages = [];
            const observer = new MutationObserver(() => {
                for (const el of document.querySelectorAll(".ant-message-notice-content")) window.__scriptReviewMessages.push(el.textContent || "");
            });
            observer.observe(document.body, { childList: true, subtree: true });
        });
        const previous = service.get(item.episodeId);
        const oldEpisode = db.getDramaEpisode(item.episodeId);
        const oldCanvas = db.getCanvasProject(item.canvasId);
        const downstream = () => pipelineStore.listJobs(item.dramaId).filter(j => j.episode_id === item.episodeId && j.stage !== "script");
        const beforeJobs = downstream();
        const beforeScript = pipelineStore.job(item.jobId);
        const beforePipeline = pipelineStore.get(item.dramaId);
        assert.equal(beforeJobs.length, 6);
        const beforeModelCalls = modelCalls;
        const currentGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
        gate = currentGate;
        try {
            await panel.getByRole("button", { name: "重新改编", exact: true }).click();
            await page.getByRole("dialog").getByRole("button", { name: "重新改编", exact: true }).click();
            await until(() => gate !== currentGate, "Studio dispatched localhost text model");
            // The queue row is produced by the actual running script job, not a mock UI payload.
            const queueRow = page.locator(`[data-studio-queue-row="pipeline:${item.jobId}"]`);
            await queueRow.waitFor();
            assert.match(await queueRow.innerText(), /改编拆镜|改编/);
            assert.equal(pipelineStore.job(item.jobId).status, "running");
            assert.deepEqual(globalResumes, [], "Rewriting a paused episode must not globally resume the drama");
            assert.deepEqual(downstream(), beforeJobs, "Proposal in flight must not reset or delete established downstream jobs");
            assert.deepEqual(db.getCanvasProject(item.canvasId), oldCanvas, "Proposal in flight must not alter H3");
            if (decision === "decline") {
                // A running, non-segment script has already entered the text model.
                // Its existing cancel-job contract must not pretend it can stop that call.
                const claimed = pipelineStore.job(item.jobId);
                const cancel = await page.request.post(config.url + "/drama/" + item.dramaId + "/pipeline/cancel-job", {
                    headers: { authorization: "Bearer fixture" }, data: { jobId: item.jobId },
                });
                assert.equal(cancel.ok(), true);
                const result = await cancel.json();
                assert.equal(result.ok, true);
                assert.equal(result.jobId, item.jobId);
                assert.equal(result.canceled, false);
                assert.match(result.message, /已派发|不写假取消/);
                assert.deepEqual(pipelineStore.job(item.jobId), claimed, "A rejected cancellation must retain the exact running script claim");
                assert.deepEqual(downstream(), beforeJobs);
                assert.deepEqual(db.getCanvasProject(item.canvasId), oldCanvas);
                assert.equal(modelCalls, beforeModelCalls + 1);
            }
            await edit(item.episodeId, { operationId: "manual-beats-" + decision,
                ops: [{ type: "set_episode_story_beats", ...expected.manualBeats }] });
        } finally { currentGate.release.resolve(); }
        const manual = service.get(item.episodeId);
        assert.deepEqual(manual.draft.storyBeats, expected.manualBeats);
        assert.deepEqual(manual.draft.director, previous.draft.director);
        const conflict = await until(() => {
            const row = pipelineStore.job(item.jobId);
            return row?.status === "awaiting_review" ? row : null;
        }, "durable awaiting_review");
        assert.equal(modelCalls, beforeModelCalls + 1);
        assert.deepEqual(service.get(item.episodeId), manual);
        assert.deepEqual(db.getCanvasProject(item.canvasId), oldCanvas);
        assert.deepEqual(downstream(), beforeJobs);
        assert.deepEqual(db.getDramaEpisode(item.episodeId), oldEpisode);
        // Reopen the same SQLite file in a fresh BackendDatabase + fresh HTTP route
        // instance. This verifies persistence independently of the generating router's
        // in-memory flight map (the main scheduler remains available to Studio).
        const reopened = new BackendDatabase(file);
        let recoveryServer;
        try {
            const recoveryConfig = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
            const recovery = startServer(reopened, recoveryConfig);
            planning.registerDramaScriptRoutes(recovery.app, reopened, recovery.stores);
            recoveryServer = recovery.app.listen(0, "127.0.0.1");
            await once(recoveryServer, "listening");
            const recovered = await fetch("http://127.0.0.1:" + recoveryServer.address().port
                + "/drama/episodes/" + item.episodeId + "/script-proposal-review/" + encodeURIComponent(item.jobId),
                { headers: { authorization: "Bearer fixture" } });
            assert.equal(recovered.ok, true);
            const receipt = await recovered.json();
            assert.equal(receipt.episodeId, item.episodeId);
            assert.equal(receipt.jobId, item.jobId);
            assert.ok(receipt.candidate.text.includes(expected.candidateScene));
            assert.equal(receipt.current.fullPlot, oldEpisode.fullPlot);
            assert.ok(receipt.reviewToken);
        } finally {
            if (recoveryServer) {
                recoveryServer.closeAllConnections();
                await new Promise(resolve => recoveryServer.close(resolve));
            }
            reopened.close();
        }
        // Verify UI indicates human decision rather than a success/failure retry.
        const queueRow = page.locator(`[data-studio-queue-row="pipeline:${item.jobId}"]`);
        await queueRow.waitFor();
        await until(async () => /待.*(核对|确认|审阅)|待.*处理|需要.*(核对|确认)/.test(await queueRow.innerText()), "review in queue");
        successClaims.push(...await page.evaluate(() => window.__scriptReviewMessages));
        assert.ok(!successClaims.some(message => /分镜已重拆|改编成功|分镜已同步/.test(message)), JSON.stringify(successClaims));

        // A new browser page must discover the server-side candidate again. No localStorage fake candidate.
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator('[data-studio-panel="script"]').waitFor();
        // Confirm the same durable, non-retryable review also has its own Inbox entry.
        await page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: /^待处理/ }).click();
        const inbox = page.locator(`[data-studio-group="script-review:${item.jobId}"]`);
        await inbox.waitFor();
        assert.match(await inbox.innerText(), /改编待确认/);
        await inbox.getByRole("button", { name: "查看改编候选", exact: true }).click();
        await panel.waitFor();
        const open = page.locator("[data-studio-script-review-open]").first();
        await open.waitFor();
        assert.match(await panel.locator("[data-studio-script-beats]").innerText(), /人工新钩子/);
        await open.click();
        const review = page.getByRole("dialog").filter({ has: page.locator("[data-studio-script-review-dialog]") });
        await review.getByText(expected.candidateScene, { exact: false }).waitFor();
        const reviewText = await review.innerText();
        for (const word of [expected.candidateScene, expected.candidateSummary, expected.oldSynopsis, expected.oldPlot, expected.candidateHook]) {
            assert.ok(reviewText.includes(word), "Review must display actual current/candidate content: " + word);
        }
        const button = review.locator(`[data-studio-script-review-${decision}]`);
        if (decision === "apply") {
            // A human edits the current script after reading the comparison. A stale approval
            // must fail, preserve both texts, and require a fresh comparison before adoption.
            const manualPlot = "人工随后补写：门外有脚步声。";
            const patch = await fetch(config.url + "/drama/episodes/" + item.episodeId, {
                method: "PATCH", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
                body: JSON.stringify({ fullPlot: manualPlot }),
            });
            assert.equal(patch.ok, true, await patch.text());
            const staleResponse = page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/script-proposal-review/"));
            await button.click();
            const stale = await staleResponse;
            assert.equal(stale.status(), 409, await stale.text());
            await review.getByRole("alert").waitFor();
            assert.equal(await button.isDisabled(), true);
            assert.equal(db.getDramaEpisode(item.episodeId).fullPlot, manualPlot);
            assert.equal(pipelineStore.job(item.jobId).status, "awaiting_review");
            assert.deepEqual(downstream(), beforeJobs);
            assert.deepEqual(db.getCanvasProject(item.canvasId), oldCanvas);
            assert.equal(modelCalls, beforeModelCalls + 1);
            await review.getByRole("button", { name: "重新读取", exact: true }).click();
            await review.getByText(manualPlot, { exact: true }).waitFor();
            await review.getByText(expected.candidateScene, { exact: false }).waitFor();
            assert.equal(await button.isEnabled(), true);
        }
        const decisionResponse = page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/script-proposal-review/"));
        await button.click();
        const response = await decisionResponse;
        assert.equal(response.ok(), true, await response.text());
        assert.equal(resolutions.length, decision === "apply" ? 2 : 1, "One request per intentional decision");
        const resolved = resolutions.at(-1);
        assert.equal(resolved.decision, decision);
        assert.ok(resolved.operationId && resolved.reviewToken);
        if (decision === "apply") assert.notEqual(resolved.reviewToken, resolutions[0].reviewToken);
        await until(() => pipelineStore.job(item.jobId).status !== "awaiting_review", "settled review");
        await pause(3300); // A real scheduler tick after the decision must not schedule a split or retry.
        const saved = db.getDramaEpisode(item.episodeId);
        if (decision === "decline") assert.deepEqual(saved, oldEpisode);
        else {
            assert.ok(saved.fullPlot.includes(expected.candidateScene), JSON.stringify(saved));
            assert.ok(saved.synopsis.includes(expected.candidateSummary), JSON.stringify(saved));
            assert.equal(saved.sourceText, oldEpisode.sourceText);
        }
        assert.deepEqual(service.get(item.episodeId).draft.storyBeats, expected.manualBeats);
        assert.deepEqual(service.get(item.episodeId).draft.director, manual.draft.director);
        assert.deepEqual(db.getCanvasProject(item.canvasId), oldCanvas);
        assert.deepEqual(downstream(), beforeJobs);
        assert.deepEqual(pipelineStore.job(item.jobId), beforeScript, "reviewed candidate must not overwrite the prior genuine split receipt");
        assert.equal(pipelineStore.get(item.dramaId).status, beforePipeline.status);
        assert.equal(pipelineStore.get(item.dramaId).pause_reason, beforePipeline.pause_reason);
        assert.deepEqual(globalResumes, []);
        assert.equal(modelCalls, beforeModelCalls + 1);
        assert.equal(splitCalls, 0);
        assert.equal(mediaCalls, 0);
        assert.equal(stores.tasks.list().length, 0);
        assert.deepEqual(pageErrors, []);
        await page.reload({ waitUntil: "domcontentloaded" });
        await panel.waitFor();
        await pause(500);
        assert.equal(await open.count(), 0, "Resolved review must not reopen after refresh");
        console.log(JSON.stringify({ decision, jobId: conflict.id, modelCalls: modelCalls - beforeModelCalls,
            shots: manual.draft.director.source.shots.length, downstreamPreserved: beforeJobs.length,
            pipelineStatus: pipelineStore.get(item.dramaId).status, staleReviewRejected: decision === "apply",
            runningCancellationTruthful: decision === "decline", inboxVisible: true, reopenedReceipt: true,
            splitCalls, mediaCalls }));
        await context.close();
    }
    console.log("PASS: real Studio UI, temporary SQLite, MCP edit while model held, queue awaiting review, durable review + both explicit decisions, no extra generation");
} catch (error) {
    if (page) {
        try { console.error("Last browser body:", (await page.locator("body").innerText()).slice(0, 7000)); } catch { /* browser may have closed */ }
    }
    throw error;
} finally {
    gate?.release.resolve();
    if (browser) await browser.close();
    if (vite) await vite.close();
    if (pipeline) await pipeline.stop();
    if (mcp) await mcp.close();
    if (mcpRoutes) await mcpRoutes.closeAll();
    if (backendServer) {
        backendServer.closeAllConnections();
        await new Promise(resolve => backendServer.close(resolve));
    }
    if (pipelineStore) pipelineStore.close();
    if (db) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
}
