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
const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    shots: cases.map(({ id }, i) => ({ id: "S" + i, scene_id: "scene", timeline_id: "main", story_order: i, duration_frames: 72,
        visual: "一束光穿过水面", subject_usages: [], utterance_refs: [], keyframes: [], reference_requirements: [] })),
    segments: cases.map(({ id }, i) => ({ id, shot_ids: ["S" + i], mode: "Ref2VA", title: "入水" + i })),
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
    app.get("/v1/models/test", (_, res) => res.json({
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
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, serviceWorkers: "block" });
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
    assert.deepEqual(await card.locator("em").allTextContents(), ["图 1", "图 2", "图 3", "图 4"]);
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
    const oldSize = await resolutionRead();
    assert.deepEqual(oldSize.effective, { width: 480, height: 864 });
    const updated = page.waitForResponse(response => response.url().includes(resolutionPath) && response.request().method() === "POST");
    await resolution.selectOption("1080p");
    assert.equal((await updated).status(), 200);
    await page.waitForFunction(() => document.querySelector('[aria-label="本段分辨率"]')?.value === "1080p");
    assert.equal(resolutionWrites, 1);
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
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-open-segment-title]").first().click();
    await page.waitForFunction(() => document.querySelector('[aria-label="本段分辨率"]')?.value === "1080p");
    console.log("Studio 1080p selection saves to the real H3 width/height fields and survives a reload; neighboring Clip stays at 480.");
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
    console.log("Studio read-only card, assets and receipt match; all five authored tokens editable.");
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
} finally {
    await browser?.close();
    await server?.close();
    api?.close();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
}
