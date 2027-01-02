// From the repo root: CHROMIUM_PATH=/usr/bin/chromium node --import ./backend/node_modules/tsx/dist/loader.mjs web/tests/studio-scene-dispatch.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { chromium } from "playwright";
import { createServer } from "vite";
import { characterGroupBindings } from "@basketikun/canvas-agent/reference-contract";
import { directorModules, directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";

// Set both before Backend modules cache their paths. Only the loopback provider is configured.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-scene-dispatch-"));
process.env.INFINITE_CANVAS_DATA_DIR = directory;
process.env.INFINITE_CANVAS_MEDIA_DIR = path.join(directory, "media");
const backend = createRequire(new URL("../../backend/package.json", import.meta.url));
const express = backend("express"), sharp = backend("sharp");
const { BackendDatabase } = await import("../../backend/src/db.ts");
const { BackendEventBus } = await import("../../backend/src/events.ts");
const { createStores } = await import("../../backend/src/stores/index.ts");
const { EpisodeProductionService } = await import("../../backend/src/drama/production.ts");
const { directorHash } = await import("../../backend/src/drama/director.ts");
const { registerDramaProductionRoutes } = await import("../../backend/src/server/drama-production-routes.ts");
const { CanvasH3Runner } = await import("../../backend/src/canvas/h3-runner.ts");
const { CanvasVideoDispatcher } = await import("../../backend/src/canvas/video-dispatcher.ts");
const { H3_EXPLICIT_WORKFLOW_SIZE } = await import("@basketikun/canvas-agent/drama/video-resolution");
const db = new BackendDatabase(path.join(directory, "fixture.sqlite"));
const stores = createStores(db), events = new BackendEventBus();
const service = new EpisodeProductionService(db, events, directory, false, () => {});
const episode = { id: "ep", dramaId: "drama", title: "澜河", episodeNumber: 1, synopsis: "", fullPlot: "澜河河底" };
const folder = { id: episode.dramaId, name: "测试", isDrama: true, createdAt: new Date().toISOString() };
const river = "澜河河底（纯环境）";
const prompt = [
    "subject_definitions:\n人物 <Picture 1> 和 <Picture 2>。",
    "summary:\n水面透下阳光。",
    "retention_analysis:\n澜河 <Picture 3> 和 <Picture 4>，构图 <Picture 5>。",
    "detailed_description:\n水草随波摆动。",
    "overall_soundscape:\n流水声。",
    "non_diegetic_music:\n静音。",
].join("\n");
const ref = (id, label, role, media = id, usage = "reference") => ({
    id, assetId: media, mediaType: "image", storageKey: "image:" + media, label, role, usage, tags: [], enabled: true,
});
const scene1 = ref("scene-a", river, "scene");
const duplicate = ref("scene-b", river, "scene");
const composedPrompt = prompt.replace("人物 <Picture 1> 和 <Picture 2>。", "按分镜构图。")
    .replace("水草随波摆动。", "[Shot 1] <Picture 1> 水草随波摆动。\n[Shot 2] <Picture 2> 波光。");
const cases = [
    { id: "same", second: duplicate, collapsed: true },
    { id: "angle", second: ref("scene-b", river, "scene", "angle") },
    { id: "frame", second: { ...duplicate, usage: "last_frame" } },
    { id: "role", second: { ...duplicate, role: "blocking" } },
    { id: "legacy", second: ref("scene-b", river, "scene", "legacy") },
    { id: "legacy-same", first: ref("scene-a", river, "scene", "legacy"), second: ref("scene-b", river, "scene", "legacy"), collapsed: true },
    { id: "switch-only", second: duplicate, compositeEnabled: true, collapsed: true },
    { id: "sheet", second: duplicate, compositeEnabled: true, sheet: true, collapsed: true },
    { id: "sheet-role", second: { ...duplicate, role: "blocking" }, compositeEnabled: true, sheet: true },
];
const bindings = cases.map(({ first = scene1, second, sheet }) => [
    ref("a", sheet ? "分镜 A" : "人物甲", sheet ? "storyboard" : "character_identity"),
    ref("b", sheet ? "分镜 B" : "人物乙", sheet ? "storyboard" : "character_identity"),
    first, second, ref("layout", "构图参考", "other"),
]);
// The composite prompt explicitly covers Shot 1 and Shot 2. Author both in the
// formal schedule, without changing the segment's total length or reference slots.
let storyOrder = 0;
const shotsByCase = cases.map(({ sheet }, i) => (sheet ? ["S" + i, "S" + i + "-B"] : ["S" + i]).map(id => ({
    id, scene_id: "scene", timeline_id: "main", story_order: storyOrder++, duration_frames: sheet ? 36 : 72,
    visual: "一束光穿过水面", subject_usages: [], utterance_refs: [], keyframes: [], reference_requirements: [],
})));
const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    shots: shotsByCase.flat(),
    segments: cases.map(({ id }, i) => ({ id, shot_ids: shotsByCase[i].map(shot => shot.id), mode: "Ref2VA", title: "入水" + i })),
    scene_registry: [{ id: "scene", name: river }],
    script_scenes: [{ id: "scene", scene_id: "scene", scene_name: river, text: "", beat_ids: [] }],
    subject_registry: [], character_registry: [], asset_plan: [], asset_cards: [], utterances: [],
    ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
};

let browser, server, api;
try {
    db.upsertCanvasFolder(folder);
    db.upsertDramaEpisode(episode);
    for (const [key, background] of Object.entries({ a: "red", b: "orange", "scene-a": "green", "scene-b": "green", angle: "blue", layout: "white" })) {
        const png = await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
        stores.media.store(png, { storageKey: "image:" + key, name: key + ".png", mimeType: "image/png", category: "input" });
    }
    // Older archives can have different keys for the same bytes but no indexed SHA.
    // Hashes computed for integrity at execution must not change the slot plan.
    db.upsertMediaFile({ ...stores.media.meta("image:scene-a"), storageKey: "image:legacy", sha256: undefined });
    assert.equal(stores.media.meta("image:legacy").sha256, undefined);
    db.createCanvasProject({ id: "canvas", title: "Canvas", connections: [], nodes: [] });
    db.updateDramaEpisode("ep", { canvasId: "canvas" });
    const director = directorProductionSchema.parse({ schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "4.3.9" },
        source, sourceHash: directorHash(source),
        modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
        artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    });
    service.edit("ep", { operationId: "fixture", expectedRevision: service.get("ep").revision, ops: [{ type: "set_director_production", director }] });

    const h3 = db.getCanvasProject("canvas").nodes.find(node => node.type.includes("minimax"));
    db.applyCanvasProjectOperations("canvas", undefined, h3.metadata.segments.map((seg, i) => ({
        type: "update_h3_segment", nodeId: h3.id, segmentId: seg.id,
        patch: { prompt: cases[i].sheet ? composedPrompt : prompt, storyboardCompositeEnabled: !!cases[i].compositeEnabled,
            styleTemplateId: null, selectedVideoModelEnabled: true, selectedVideoModel: "local::test", referenceBindings: bindings[i],
            aspectRatio: "9:16",
            selectedVideoModelFieldValues: { "local::test::test": { video_w: 480, video_h: 864, step_count: 22 } } },
    })), { operationId: "clip-fixture", source: { kind: "user" } });
    const app = express(), submitted = [];
    app.use(express.json());
    registerDramaProductionRoutes(app, service);
    const slots = ["picture1", "picture2", "picture3", "picture4", "picture5"];
    let modelOffline = false;
    app.get("/v1/models/test", (_, res) => modelOffline ? res.status(503).json({ error: "offline" }) : res.json({
        id: "test", fields: [
            { id: "prompt", type: "text", isPrompt: true },
            { id: "video_w", type: "number", min: 0, max: 2048, step: 32, default: 480 },
            { id: "video_h", type: "number", min: 0, max: 2048, step: 32, default: 864 },
            { id: "step_count", type: "number", default: 18 },
        ], standard_params: { roles: [
            { role: "width", field: "video_w", bound: true }, { role: "height", field: "video_h", bound: true },
        ] }, media_inputs: { images: slots },
    }));
    app.post("/v1/videos", express.json(), (req, res) => {
        submitted.push(req.body);
        res.json({ id: "mock-" + submitted.length });
    });
    app.get("/v1/videos/:id", (_, res) => res.json({ status: "completed", media: [
        { url: baseUrl + "/fixture.mp4", mime_type: "video/mp4", filename: "fixture.mp4" },
    ] }));
    app.get("/fixture.mp4", (_, res) => res.type("video/mp4").send(Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex")));
    api = app.listen(0, "127.0.0.1");
    await once(api, "listening");
    const baseUrl = "http://127.0.0.1:" + api.address().port;
    stores.settings.set("ai.config", { videoModel: "local::test", channels: [
        { id: "local", kind: "openai", apiFormat: "openai", baseUrl, apiKey: "fixture", models: [{ name: "test", capability: "video" }] },
    ] });
    stores.settings.set("drama.pipeline.options.drama", { videoResolution: "480p", videoAspectRatio: "9:16" });
    const runner = new CanvasH3Runner(stores, events, new CanvasVideoDispatcher(stores, {}, {}));
    const productionPath = "/drama/episodes/ep/production";
    const resolutionPath = productionPath + "/segment-video-resolution";
    const resolutionRead = (targetId = cases[0].id) => fetch(baseUrl + resolutionPath + "?targetId=" + targetId).then(response => response.json());
    const resolutionWrite = (revision, tier, targetId = cases[0].id) => fetch(baseUrl + resolutionPath, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
            targetId, tier, model: "local::test", expectedCanvasRevision: revision, operationId: "proof-" + tier,
        }),
    });
    const production = (await (await fetch(baseUrl + productionPath)).json()).production;
    const board = production.draft.director.source.segments;
    assert.deepEqual(board.map(s => s.state.request.referencesSent), [4, 5, 5, 5, 5, 4, 4, 3, 4]);
    assert.deepEqual(board[0].state.sceneSubmission?.aliases, { "scene-b": "scene-a" });
    assert.equal(board[0].state.sceneSubmission.ordinals.layout, 4);
    for (const [i, { collapsed, sheet }] of cases.entries()) {
        if (sheet) assert.deepEqual(board[i].state.sceneSubmission?.sheet, { panelIds: ["a", "b"], columns: 2 });
        if (!collapsed && !sheet) assert.equal(board[i].state.sceneSubmission, undefined);
    }

    server = await createServer({ root: path.resolve(import.meta.dirname, ".."), server: { port: 0, host: "127.0.0.1", hmr: false, watch: null },
        optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] } });
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const errors = [], copies = [];
    let resolutionWrites = 0;
    await page.addInitScript(() => {
        window.copied = [];
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => window.copied.push(text) } });
    });
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    page.setDefaultTimeout(30000);
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        if (url.pathname === resolutionPath) {
            const response = await fetch(baseUrl + url.pathname + url.search, request.method() === "GET" ? {} : {
                method: "POST", headers: { "Content-Type": "application/json" }, body: request.postData(),
            });
            if (request.method() === "POST" && response.ok) resolutionWrites++;
            return route.fulfill({ status: response.status, json: await response.json() });
        }
        if (url.pathname === productionPath + "/segment-submission-preview") {
            const preview = await fetch(baseUrl + url.pathname, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: request.postData(),
            });
            const json = await preview.json();
            copies.push(json);
            return route.fulfill({ status: preview.status, json });
        }
        if (url.pathname.startsWith("/media/")) {
            const key = decodeURIComponent(url.pathname.split("/")[2]);
            if (stores.media.meta(key)) return route.fulfill({ contentType: "image/png", body: await stores.media.read(key) });
        }
        const payload = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [folder],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/drama/episodes") payload.episodes = [{ ...episode, canvasId: "canvas" }];
        if (url.pathname === "/drama/episodes/ep") payload.canvas = db.getCanvasProject("canvas");
        if (url.pathname === productionPath) payload.production = production;
        return route.fulfill({ json: payload });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=drama&episodeId=ep", { timeout: 240000 });
    await page.locator('[data-studio-panel="script"]').waitFor({ timeout: 180000 });
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const card = page.locator("[data-studio-segment-refs]").first();
    await card.waitFor();
    assert.deepEqual(await card.locator("em").allTextContents(), ["图 1", "图 2", "图 3/4", "图 5"]);
    const alternateAngleCard = page.locator("[data-studio-segment-refs]").nth(1);
    await alternateAngleCard.waitFor();
    assert.deepEqual(await alternateAngleCard.locator("em").allTextContents(), ["图 1", "图 2", "图 3", "图 4", "图 5"]);
    const submissionCount = card.locator("[data-studio-submitted-count]");
    assert.equal(await submissionCount.innerText(), "实际提交 4 张");
    await submissionCount.hover();
    await page.getByRole("tooltip").filter({ hasText: "同一张图用作尾帧等不同用途时仍单独提交" }).waitFor();
    // Production still returns the old digest alias. The newer canvas keeps the same
    // five IDs, archives and order, but one scene is now a last-frame input.
    const detailPath = url => url.pathname === "/drama/episodes/ep";
    const newerCanvas = async route => {
        const canvas = db.getCanvasProject("canvas");
        canvas.revision += 1;
        const clip = canvas.nodes.find(n => n.id === h3.id).metadata.segments[0];
        clip.referenceBindings.find(b => b.id === duplicate.id).usage = "last_frame";
        return route.fulfill({ json: { ok: true, canvas } });
    };
    await page.route(detailPath, newerCanvas);
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await card.waitFor();
    assert.deepEqual(await card.locator("em").allTextContents(), ["图 1", "图 2", "图 3", "图 4", "图 5"]);
    assert.equal(await card.locator("[data-studio-submitted-count]").count(), 0);
    await page.unroute(detailPath, newerCanvas);

    // The Clip can store just two plain bindings while both outfits live only in character groups.
    // Deliberately reverse the stored array, keep an archived take and a stale scene plan.
    const firstId = h3.metadata.segments[0].id;
    const group = (id, media, role) => ({ id, characterNodeId: id, characterName: id, characterAssetId: id + "-asset", outfitEnabled: true, voiceEnabled: false,
        outfits: [{ id: id + "-look", name: "造型", role, enabled: true, storageKey: "image:" + media, url: "/media/image%3A" + media }] });
    const fixture = { id: firstId, duration: 7, prompt: "<Picture 1> <Picture 2> <Picture 3> <Picture 4>", taskMode: "ref2va",
        referenceBindings: [ref("layout", "<Picture 1>", "blocking"), scene1],
        referenceOrder: ["scene-a", "layout"], productionClipProjection: { targetId: cases[0].id },
        h3CharacterGroups: { g: group("g", "a", "character_identity"), dragon: group("dragon", "b", "character_turnaround") } };
    const currentClip = async route => {
        const canvas = db.getCanvasProject("canvas");
        const first = canvas.nodes.find(n => n.id === h3.id).metadata.segments.find(s => s.id === firstId);
        Object.assign(first, fixture, { results: [{ storageKey: "video:archived", referenceBindings: [duplicate] }] });
        await route.fulfill({ json: { ok: true, canvas, project: canvas } });
    };
    await page.route(detailPath, currentClip);
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const thumbs = card.locator("img");
    await thumbs.nth(3).waitFor();
    const mediaKeys = locator => locator.evaluateAll(imgs => imgs.map(img => decodeURIComponent(img.src).match(/image:[a-z-]+/)[0]));
    const expected = ["image:scene-a", "image:layout", "image:a", "image:b"];
    assert.deepEqual(await mediaKeys(thumbs), expected);
    assert.deepEqual(await card.locator("em").allTextContents(), ["图 1", "图 2", "图 3", "图 4"]);
    await page.locator("[data-studio-open-segment-title]").first().click();
    await page.locator('[data-studio-editor-tab="references"]').click();
    await page.locator('[data-studio-segment-reference-policy][open]').waitFor();
    await page.locator("[data-studio-ref-badge]").nth(3).waitFor();
    assert.deepEqual((await page.locator("[data-studio-ref-badge]").allTextContents()).sort(), ["参考图 1", "参考图 2", "参考图 3", "参考图 4"]);
    assert.deepEqual(await page.locator("[data-studio-ref-chip]").evaluateAll(tags => tags.map(t => t.dataset.studioRefChip)), ["1", "2", "3", "4"]);
    assert.equal(await page.locator("[data-picture-stale]").count(), 0);
    const characterGroup = page.locator('[data-studio-ref-group="character"]');
    assert.equal(await characterGroup.locator("[data-studio-ref-h3]").count(), 2);
    assert.equal(await characterGroup.locator("[data-studio-ref-toggle], [data-studio-ref-move-down]").count(), 0);
    assert.ok(await page.locator('[data-studio-ref-toggle="scene-a"]').isEnabled());
    await page.unroute(detailPath, currentClip);
    const checkH3 = async (clip, keys) => {
        const h3Page = await page.context().newPage();
        await h3Page.addInitScript(clip => { window.fixtureClip = clip; }, clip);
        await h3Page.route("**/*", async route => {
            const url = new URL(route.request().url());
            if (url.origin === origin && !url.pathname.startsWith("/media/")) return route.continue();
            if (url.pathname.startsWith("/media/")) return route.fulfill({ contentType: "image/png", body: await stores.media.read(decodeURIComponent(url.pathname.split("/")[2])) });
            return route.abort();
        });
        await h3Page.goto(origin + "/tests/h3-reference-compatibility.html");
        const h3Images = h3Page.locator(".minimax-ref-grid .minimax-ref-media img");
        await h3Images.nth(3).waitFor();
        assert.deepEqual(await mediaKeys(h3Images), keys);
        await h3Page.close();
    };
    await checkH3(fixture, expected);

    // Ordinary character bindings remain editable, but never swap with an H3-only outfit.
    fixture.referenceBindings.push(ref("plain-a", "甲", "character_identity", "angle"), ref("plain-b", "乙", "character_identity", "scene-b"));
    fixture.referenceOrder.push("plain-a", "plain-b");
    await page.route(detailPath, currentClip);
    const canvasPath = url => url.pathname === "/canvas/projects/canvas";
    await page.route(canvasPath, currentClip);
    const groupFixtureUrl = page.url();
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-open-segment-title]").first().click();
    await page.locator('[data-studio-editor-tab="references"]').click();
    await page.locator('[data-studio-segment-reference-policy][open]').waitFor();
    await characterGroup.locator("[data-studio-ref-h3]").first().waitFor();
    assert.ok(await characterGroup.locator('[data-studio-ref-toggle="plain-a"]').isEnabled());
    assert.ok(await characterGroup.locator('[data-studio-ref-card="plain-a"] [data-studio-ref-move-down]').isEnabled());
    assert.ok(await characterGroup.locator('[data-studio-ref-card="plain-b"] [data-studio-ref-move-down]').isDisabled());
    await characterGroup.locator("[data-studio-ref-h3]").first().click();
    const overlayView = page.locator("[data-workbench-canvas]");
    await overlayView.waitFor();
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("workbench-canvas-v1:drama-studio") || "null")?.visible);
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem("workbench-canvas-v1:drama-studio")).target),
        { projectId: "canvas", nodeId: h3.id, segmentId: firstId });
    await characterGroup.waitFor({ state: "hidden" });
    assert.ok(await overlayView.evaluate(el => el.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))));
    await page.unroute(canvasPath, currentClip);
    await page.unroute(detailPath, currentClip);
    await page.evaluate(() => sessionStorage.removeItem("workbench-canvas-v1:drama-studio"));
    await page.goto(groupFixtureUrl);
    console.log("Current Studio card, editor and H3 timeline agree on all four active refs.");
    // Re-enter Studio after a bogus historical ready status and a real empty Clip.
    // A compiled snapshot must not enable video submission for the missing write.
    const firstClipId = h3.metadata.segments[0].id;
    const isEpisodeDetail = url => url.pathname === "/drama/episodes/ep";
    const overlay = async route => {
        const canvas = structuredClone(db.getCanvasProject("canvas"));
        const first = canvas.nodes.find(node => node.id === h3.id).metadata.segments.find(seg => seg.id === firstClipId);
        first.prompt = "";
        first.promptCustom = true;
        await route.fulfill({ json: { ok: true, canvas } });
    };
    const oldState = board[0].state.promptStatus;
    board[0].state.promptStatus = "ready";
    const draftArtifacts = production.draft.director.artifacts;
    production.draft.director.artifacts = [...draftArtifacts, { kind: "h3", targetId: cases[0].id, status: "ok", prompt: "不可当成写回的旧稿" }];
    await page.route(isEpisodeDetail, overlay);
    const studioUrl = page.url();
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const missing = page.locator("[data-segment]").first();
    await missing.waitFor();
    assert.match(await missing.getAttribute("aria-label"), /第 1 段.*待撰写提示词/);
    assert.equal(await missing.locator("[data-studio-segment-generate]").isDisabled(), true);
    assert.equal(await page.locator("[data-studio-segment-generate]").nth(1).isEnabled(), true);
    assert.equal(submitted.length, 0);
    await page.unroute(isEpisodeDetail, overlay);
    board[0].state.promptStatus = oldState;
    production.draft.director.artifacts = draftArtifacts;
    await page.goto(studioUrl);
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    console.log("Studio refuses video for an empty Clip despite a historical ready state and old compilation.");
    await page.locator("[data-studio-open-segment-title]").first().click();
    const resolution = page.getByRole("combobox", { name: "本段分辨率" });
    await resolution.waitFor({ timeout: 10000 });
    await resolution.locator("option", { hasText: "1080p · 1088 × 1920" }).waitFor({ state: "attached" });
    // Simulate the original failing endpoint: capability disappears between opening
    // the settings and POST. A tier must persist without guessing pixel dimensions.
    modelOffline = true;
    const offlineWrite = page.waitForResponse(response => response.url().includes(resolutionPath) && response.request().method() === "POST");
    await resolution.selectOption("900p");
    assert.equal((await offlineWrite).status(), 200);
    await resolution.locator("option", { hasText: "900p · 待核对" }).waitFor({ state: "attached" });
    assert.equal(await resolution.inputValue(), "900p");
    const offlineSize = await resolutionRead();
    assert.equal(offlineSize.tier, "900p");
    assert.equal(offlineSize.effective, null);
    assert.equal(submitted.length, 0);
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-open-segment-title]").first().click();
    await page.waitForFunction(() => document.querySelector('[aria-label="本段分辨率"]')?.value === "900p");
    modelOffline = false;
    await page.getByRole("button", { name: "重新核对" }).click();
    await resolution.locator("option", { hasText: "900p · 896 × 1600" }).waitFor({ state: "attached" });
    const oldSize = await resolutionRead();
    assert.deepEqual(oldSize.effective, { width: 896, height: 1600 });
    const updated = page.waitForResponse(response => response.url().includes(resolutionPath) && response.request().method() === "POST");
    await resolution.selectOption("1080p");
    assert.equal((await updated).status(), 200);
    await page.waitForFunction(() => document.querySelector('[aria-label="本段分辨率"]')?.value === "1080p");
    assert.equal(resolutionWrites, 2);
    assert.equal(submitted.length, 0, "changing settings never starts a model job");
    const newSize = await resolutionRead();
    assert.deepEqual(newSize.effective, { width: 1088, height: 1920 });
    assert.equal(newSize.explicit, true);
    const physical = db.getCanvasProject("canvas").nodes.find(node => node.id === h3.id).metadata.segments[0];
    assert.deepEqual(physical.selectedVideoModelFieldValues["local::test::test"], {
        video_w: 1088, video_h: 1920, step_count: 22, [H3_EXPLICIT_WORKFLOW_SIZE]: true,
    });
    assert.deepEqual((await resolutionRead(cases[1].id)).effective, { width: 480, height: 864 });
    const stale = await resolutionWrite(oldSize.revision, "720p");
    assert.equal(stale.status, 409);
    await page.waitForFunction(() => document.querySelector('[aria-label="本段分辨率"]')?.value === "1080p");
    console.log("Studio 1080p selection saves to the real H3 width/height fields and survives a reload; neighboring Clip stays at 480.");
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    await page.locator('summary').filter({hasText:"高级参数与生成依据"}).click();
    const assets = page.locator("[data-studio-segment-assets]");
    await assets.waitFor();
    for (const [i, { collapsed, sheet }] of cases.entries()) {
        if (i) await page.getByRole("button", { name: "下一段", exact: true }).first().click();
        const n = 5 - Number(!!collapsed) - Number(!!sheet);
        await assets.getByText(n + " 项 · " + n + " 张可用参考图", { exact: true }).waitFor();
        assert.ok((await page.locator('[data-studio-receipt-row="references"]').innerText()).includes(n + "/" + n + " 张"));
        // Even after collapsing the read-only slots, editing must expose all five original numbers.
        assert.deepEqual(await page.locator("[data-picture-token]").evaluateAll(tokens => tokens.map(t => t.dataset.pictureToken)),
            sheet ? ["3", "4", "5", "1", "2"] : ["1", "2", "3", "4", "5"]);
        assert.equal(await page.locator("[data-picture-stale]").count(), 0);
        assert.equal(await assets.getByText(river, { exact: true }).count(), collapsed ? 1 : 2);
        if (sheet) {
            await assets.getByText("合成分镜图", { exact: true }).waitFor();
            assert.equal(await assets.locator("[data-studio-submission-sheet] img").count(), 2);
        }
        await page.locator("[data-studio-seg-copy-submission]").click();
        await page.waitForFunction(count => window.copied.length === count, i + 1);
        const copied = await page.evaluate(() => window.copied.at(-1));
        assert.equal(copies[i].mediaSubmitted, false);
        assert.equal(copied.match(/^Picture \d+:/gm).length, n);
        assert.ok(copied.endsWith("\n\n" + copies[i].compiledPrompt));
        if (sheet) assert.match(copied, /Picture 1: 合成分镜图 · 暂无归档键/);
        assert.deepEqual(await assets.locator("[data-studio-segment-ref-ordinal]").allTextContents(), Array.from({ length: n }, (_, j) => "参考图 " + (j + 1)));
    }
    assert.deepEqual(errors, []);
    assert.equal(submitted.length, 0, "copy does not start a model job");
    console.log("Studio display keeps five authored numbers; submission preview and receipt match the model slots.");
    // Scope async sheet cleanup to this fixture so we can drain it before closing SQLite.
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = directory;
    const input = { projectId: "canvas", nodeId: h3.id, runFromCurrent: true, skipCompleted: false,
        params: { size: "480x864", resolution: "480", dramaResolutionFallback: true } };
    const preview = runner.preview(input);
    assert.equal(preview.ready, true, JSON.stringify(preview.diagnostics));
    const parent = runner.start({ ...input, expectedPlanHash: preview.planHash }, "scene-run");
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && ["running", "queued"].includes(stores.tasks.get(parent.id).status)) await pause(100);
    const task = stores.tasks.get(parent.id);
    assert.equal(task.status, "succeeded", task.error);
    const hasSheetScratch = () => fs.readdirSync(directory).some(name => name.startsWith("infinite-canvas-h3-storyboard-"));
    while (Date.now() < deadline && hasSheetScratch()) await pause(50);
    assert.equal(hasSheetScratch(), false, "sheet inputs cleaned up when their model job finished");
    assert.equal(submitted.length, cases.length);
    assert.deepEqual([submitted[0].size, submitted[0].fields.video_w, submitted[0].fields.video_h], ["1088x1920", 1088, 1920]);
    assert.equal(submitted[0].fields[H3_EXPLICIT_WORKFLOW_SIZE], undefined);
    assert.deepEqual([submitted[1].size, submitted[1].fields.video_w, submitted[1].fields.video_h], ["480x864", 480, 864]);
    assert.equal(task.input.runPlan.referenceDigests["image:scene-b"], stores.media.meta("image:scene-b").sha256);
    const saved = db.getCanvasProject("canvas").nodes.find(n => n.id === h3.id).metadata.segments;
    for (const [i, { collapsed, sheet }] of cases.entries()) {
        const request = submitted[i];
        const keys = bindings[i].filter(b => (!collapsed || b.id !== "scene-b") && (!sheet || b.id !== "b"))
            .map(b => sheet && b.id === "a" ? "" : b.storageKey);
        assert.deepEqual(copies[i].images.map(r => r.storageKey), keys);
        assert.deepEqual(preview.clips[i].referenceMap.map(r => r.storageKey || ""), keys);
        assert.equal(request.prompt, copies[i].compiledPrompt);
        assert.equal(request.fields.prompt, request.prompt);
        const images = slots.map(k => request.fields[k]).filter(Boolean);
        if (sheet) {
            const png = Buffer.from(images[0].split(",")[1], "base64");
            const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
            assert.deepEqual([info.width, info.height], [16, 8]);
            assert.deepEqual([...data.subarray(0, 3), ...data.subarray(24, 27)], [255, 0, 0, 255, 165, 0]);
            assert.deepEqual(request.prompt.match(/<Picture \d+>/g), collapsed
                ? ["<Picture 2>", "<Picture 2>", "<Picture 3>", "<Picture 1>", "<Picture 1>"]
                : ["<Picture 2>", "<Picture 3>", "<Picture 4>", "<Picture 1>", "<Picture 1>"]);
        } else {
            assert.equal(request.prompt, collapsed ? prompt.replace("<Picture 4>", "<Picture 3>").replace("<Picture 5>", "<Picture 4>") : prompt);
        }
        const offset = sheet ? 1 : 0;
        assert.deepEqual(images.slice(offset), await Promise.all(keys.slice(offset).map(async k => "data:image/png;base64," + (await stores.media.read(k)).toString("base64"))));
        assert.equal(saved[i].prompt, sheet ? composedPrompt : prompt);
        assert.equal(saved[i].referenceBindings.length, 5);
        const log = stores.logs.list({ projectId: "canvas", nodeId: h3.id, segmentId: saved[i].id }).find(l => l.platform === "selected-video-model");
        assert.equal(log.inputCounts.image, keys.length);
        assert.deepEqual(log.references.slice(offset).map(r => r.storageKey), keys.slice(offset));
        if (sheet) {
            assert.deepEqual(log.params.submission.storyboardComposite.sourceBindingIds, ["a", "b"]);
            assert.equal(images[0], "data:image/png;base64," + (await stores.media.read(log.references[0].storageKey)).toString("base64"));
        }
        assert.equal(log.params.submission.editableReferences.length, 5);
        assert.equal(log.params.submission.compiledPrompt, request.prompt);
    }
    console.log("H3 preview, submitted model images, remapped prompt and generation log match:", submitted.map(s => slots.filter(k => s.fields[k]).length));

    // Go through real production ops, then reload SQLite-backed Studio and the H3
    // timeline. Only the two scenes are stored bindings: outfits occupy slots 1/3.
    const { g, dragon } = fixture.h3CharacterGroups;
    const actor = characterGroupBindings(g)[0].id, monster = characterGroupBindings(dragon)[0].id;
    const initialOrder = [actor, "scene-a", monster, "angle"];
    const newOrder = [actor, "angle", monster, "scene-a"];
    const live = () => db.getCanvasProject("canvas").nodes.find(n => n.id === h3.id).metadata.segments.find(s => s.id === firstId);
    db.applyCanvasProjectOperations("canvas", undefined, [
        ...[g, dragon].map(gr => ({ type: "add_node", id: gr.id, nodeType: "character", title: gr.characterName,
            position: { x: 0, y: 0 }, width: 200, height: 300,
            metadata: { characterName: gr.characterName, characterAssetId: gr.characterAssetId, characterImages: gr.outfits } })),
        { type: "update_h3_segment", nodeId: h3.id, segmentId: firstId, patch: {
            referenceBindings: [scene1, ref("angle", "山", "scene")], referenceOrder: initialOrder,
            prompt: "甲 <Picture 1> 水 <Picture 2> 乙 <Picture 3>", h3CharacterGroups: { g, dragon },
        } },
    ], { operationId: "group-order-setup", runtimeWrite: true });
    await page.route(url => [productionPath, productionPath + "/ops"].includes(url.pathname), async route => {
        const req = route.request(), url = new URL(req.url());
        const response = await fetch(baseUrl + url.pathname + url.search, {
            method: req.method(), headers: { "Content-Type": "application/json" }, body: req.postData(),
        });
        await route.fulfill({ status: response.status, json: await response.json() });
    });
    const reopen = async () => {
        await page.reload();
        await page.getByRole("button", { name: "分镜", exact: true }).click();
        await thumbs.nth(3).waitFor();
        await page.locator("[data-studio-open-segment-title]").first().click();
        await page.locator('[data-studio-editor-tab="references"]').click();
        await page.locator('[data-studio-segment-reference-policy][open]').waitFor();
        await page.locator("[data-studio-ref-badge]").nth(3).waitFor();
    };
    const checkEdit = async (selector, enabled) => {
        const response = page.waitForResponse(res => new URL(res.url()).pathname === productionPath + "/ops");
        await page.locator(selector).click();
        assert.equal((await response).status(), 200);
        assert.deepEqual(live().referenceOrder, newOrder);
        assert.deepEqual(live().referenceBindings.map(ref => ref.id), ["angle", "scene-a"]);
        assert.equal(live().referenceBindings[0].enabled, enabled);
        assert.equal(live().prompt, enabled ? "甲 <Picture 1> 水 <Picture 4> 乙 <Picture 3>" : "甲 <Picture 1> 水 <Picture 3> 乙 <Picture 2>");
        await page.waitForFunction(tokens => Array.from(document.querySelectorAll("[data-picture-token]"), el => el.dataset.pictureToken).join() === tokens,
            enabled ? "1,4,3" : "1,3,2");
        await page.locator('[data-studio-ref-toggle="angle"][aria-pressed="' + enabled + '"]').waitFor();
    };
    await reopen();
    assert.deepEqual(await mediaKeys(thumbs), ["image:a", "image:scene-a", "image:b", "image:angle"]);
    await checkEdit('[data-studio-ref-card="scene-a"] [data-studio-ref-move-down]', true);
    await checkEdit('[data-studio-ref-toggle="angle"]', false);
    assert.deepEqual(await mediaKeys(thumbs), ["image:a", "image:b", "image:scene-a"]);
    await checkEdit('[data-studio-ref-toggle="angle"]', true);
    await reopen();
    const reordered = ["image:a", "image:angle", "image:b", "image:scene-a"];
    assert.deepEqual(await mediaKeys(thumbs), reordered);
    assert.deepEqual(await page.locator("[data-picture-token]").evaluateAll(tokens => tokens.map(t => t.dataset.pictureToken)), ["1", "4", "3"]);
    assert.deepEqual(service.get("ep").draft.director.source.segments[0].referenceOverrides.order, newOrder);
    await checkH3(live(), reordered);
    assert.deepEqual(errors, []);
    assert.equal(submitted.length, cases.length, "editing references must not submit another job");
    console.log("Studio scene swap, off/on, Picture identities, SQLite reload and H3 timeline preserve live outfit positions.");
} finally {
    await browser?.close();
    await server?.close();
    api?.close();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
}
