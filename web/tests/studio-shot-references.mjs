// From repo root: CHROMIUM_PATH=/usr/bin/chromium node --import ./backend/node_modules/tsx/dist/loader.mjs web/tests/studio-shot-references.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";
import { directorModules, directorProductionSchema, productionEditSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../../backend/src/db.ts";
import { BackendEventBus } from "../../backend/src/events.ts";
import { EpisodeProductionService } from "../../backend/src/drama/production.ts";
import { directorHash, publicProductionRecord } from "../../backend/src/drama/director.ts";

// Real Studio panels + production service with an isolated SQLite database. No model providers.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-shot-references-"));
const db = new BackendDatabase(path.join(directory, "runtime.sqlite"));
const service = new EpisodeProductionService(db, new BackendEventBus(), directory, false, () => {});
const episode = { id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", fullPlot: "A scene" };
const projectId = "canvas", person = "同名角色";
const sourceNode = nodeId => ({ projectId, nodeId });
const image = (storageKey, outfit) => ({ storageKey, outfit, url: "/media/" + storageKey, width: 1, height: 1 });
const node = (id, type, title, metadata) => ({ id, type, title, metadata, width: 200, height: 300, position: { x: 0, y: 0 } });
const binding = (id, nodeId, outfit) => ({
    id, assetId: "asset-" + id, sourceNode: sourceNode(nodeId),
    selection: outfit ? { mode: "selected_result", resultId: nodeId + ":character-image:" + outfit } : { mode: "node_selection" },
    provides: [outfit ? "clothing" : "identity"], retain: [], exclude: [], applicableState: {}, defaultFor: outfit ? [] : ["identity"],
});
const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    character_registry: ["P", "Q"].map(id => ({ id, name: person })),
    scene_registry: [{ id: "scene", name: "庭院" }],
    script_scenes: [{ id: "scene", scene_id: "scene", scene_name: "庭院", text: "", beat_ids: [] }],
    subject_registry: ["P", "Q"].map(id => ({
        id: "SUB_" + id, kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id },
        pictureBindings: [binding(id + "_ID", "node-" + id), binding(id + "_LOOK", "node-" + id, "image:look-" + id)],
    })),
    asset_plan: [], asset_cards: [], utterances: [],
    shots: ["S1", "S2"].map((id, i) => ({
        id, scene_id: "scene", timeline_id: "main", story_order: i, duration_frames: 96,
        subject_usages: [{ subjectId: "SUB_P", presentation: "visible", pictureBindingIds: [], referencePurpose: ["identity"], continuityFactIds: [], stateRequirements: [] }],
        camera: { framing: "MCU", attention_subject_ids: ["SUB_P"], editorial_reason: "保持人物清晰" },
        visual: "窗前 " + id, utterance_refs: [], reference_requirements: [],
        keyframes: i ? [] : [{ id: "opening", assetId: "frame", anchor: "opening", sourceNode: sourceNode("frame"),
            selection: { mode: "node_selection" }, subjectIds: ["SUB_P"], retain: [], exclude: [], requiredForSubmission: false }],
    })),
    segments: [{ id: "C1", shot_ids: ["S1", "S2"], mode: "Ref2VA", mode_lock: "Ref2VA", mode_selection_reason: "Use the identity reference." }],
    ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
};
const saved = () => service.get("ep").draft.director.source;
const current = () => saved().shots[0];
let browser, server;
try {
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode(episode);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO7sAAAAASUVORK5CYII=", "base64");
    for (const key of ["a", "b", "frame", "look-P", "look-Q", "cover-P", "cover-Q"]) {
        const filePath = path.join(directory, key + ".png");
        fs.writeFileSync(filePath, png);
        db.upsertMediaFile({ storageKey: "image:" + key, filePath, mimeType: "image/png", bytes: png.length, width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString() });
    }
    db.createCanvasProject({
        id: projectId, title: "Canvas", connections: [],
        nodes: [
            ...["a", "b", "frame"].map(id => node(id, "image", "构图 " + id, image("image:" + id))),
            ...["P", "Q"].map(id => node("node-" + id, "character", person, {
                characterName: person, characterPrimaryIndex: 0,
                productionEntity: { ownerKind: "episode", ownerId: "ep", kind: "character", entityId: id },
                characterImages: [image("image:cover-" + id, "常服"), image("image:look-" + id, id === "P" ? "夜行衣" : "替身造型")],
            })),
        ],
    });
    db.updateDramaEpisode("ep", { canvasId: projectId });
    const director = directorProductionSchema.parse({ schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "4.3.9" },
        source, sourceHash: directorHash(source),
        modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
        artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    });
    service.edit("ep", { operationId: "fixture", expectedRevision: service.get("ep").revision, ops: [{ type: "set_director_production", director }] });
    const initial = saved();
    server = await createServer({ root: path.resolve(import.meta.dirname, ".."), server: { port: 0, host: "127.0.0.1", hmr: false, watch: null },
        optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] } });
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    const errors = [], writes = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    page.setDefaultTimeout(120000);
    page.setDefaultNavigationTimeout(360000);
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        if (request.resourceType() === "image") return route.fulfill({ contentType: "image/png", body: png });
        const payload = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [{ id: "drama", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/drama/episodes") payload.episodes = [{ ...episode, canvasId: projectId }];
        if (url.pathname === "/drama/episodes/ep") payload.canvas = db.getCanvasProject(projectId);
        if (url.pathname === "/drama/episodes/ep/production") payload.production = publicProductionRecord(service.get("ep"));
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !url.pathname.startsWith("/canvas/draft-sessions/")) {
            writes.push(url.pathname);
            assert.equal(url.pathname, "/drama/episodes/ep/production/ops");
            const command = productionEditSchema.parse(request.postDataJSON());
            assert.equal(command.expectedRevision, service.get("ep").revision);
            payload.production = publicProductionRecord(service.edit("ep", command));
        }
        return route.fulfill({ json: payload });
    });
    const references = page.locator('[data-studio-shot-references="S1"]');
    const open = async (board = false) => {
        await page.goto(origin + "/tests/studio-refresh.html?dramaId=drama&episodeId=ep&theme=" + (board ? "dark" : "light"));
        await page.locator('[data-studio-script-shot="S1"]').waitFor({ timeout: 360000 });
        if (board) {
            await page.getByRole("button", { name: "分镜", exact: true }).click();
            await page.locator("[data-studio-segment-shots] button").first().dblclick();
        } else await page.locator('[data-studio-script-shot="S1"]').click();
        await page.locator("[data-studio-shot-editor]").waitFor();
        await references.waitFor();
    };
    await open(true);
    console.log("Opened the Shot editor from the storyboard.");
    const add = references.getByRole("combobox", { name: "添加构图参考" });
    const composition = references.locator("[data-studio-composition]");
    const look = references.locator('[data-studio-shot-binding="P_LOOK"]');
    const identity = references.locator('[data-studio-shot-binding="P_ID"]');
    const waitSaved = async action => {
        const [receipt] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/production/ops")), action()]);
        assert.equal(receipt.status(), 200);
        await page.locator('[data-studio-shot-references="S1"][aria-busy="false"]').waitFor();
        assert.deepEqual(current().keyframes, initial.shots[0].keyframes);
        assert.deepEqual(saved().shots[1], initial.shots[1]);
    };
    const choose = async (field, name) => {
        await field.click();
        const menu = page.locator(".ant-select-dropdown:visible");
        await menu.waitFor();
        const item = menu.getByText(name, { exact: true });
        await item.waitFor();
        await waitSaved(() => item.click());
    };
    assert.equal(await composition.count(), 0);
    assert.equal(await references.locator("[data-studio-shot-subject]").count(), 1);
    assert.equal(await references.getByText(/替身造型/).count(), 0);
    await choose(add, "构图 a");
    const [first] = current().reference_requirements;
    assert.deepEqual(first.sourceNode, sourceNode("a"));
    console.log("Added composition reference.");
    await open();
    await composition.getByText("构图 a", { exact: true }).waitFor();
    await choose(composition.getByRole("combobox"), "构图 b");
    const [replacement] = current().reference_requirements;
    assert.equal(replacement.id, first.id);
    assert.deepEqual(replacement.sourceNode, sourceNode("b"));
    const resolved = service.resolveSubjectPictureInputs("ep", service.get("ep").draft.director, ["C1"]);
    assert.equal(resolved.assets[replacement.asset_id].storageKey, "image:b");
    console.log("Replaced reference and resolved archived media.");
    await open(true);
    await composition.getByText("构图 b", { exact: true }).waitFor();
    await waitSaved(() => composition.getByRole("button", { name: "解除绑定" }).click());
    assert.deepEqual(current().reference_requirements, []);
    await choose(add, "同名角色 · 夜行衣");
    const [pinned] = current().reference_requirements;
    assert.deepEqual(pinned.sourceNode, sourceNode("node-P"));
    assert.deepEqual(pinned.selection, { mode: "selected_result", resultId: "node-P:character-image:image:look-P" });
    assert.equal(service.resolveSubjectPictureInputs("ep", service.get("ep").draft.director, ["C1"]).assets[pinned.asset_id].storageKey, "image:look-P");
    await waitSaved(() => composition.getByRole("button", { name: "解除绑定" }).click());
    await waitSaved(() => look.click());
    assert.deepEqual(current().subject_usages[0].pictureBindingIds, ["P_ID", "P_LOOK"]);
    await open();
    assert.equal(await composition.count(), 0);
    assert.equal(await look.getAttribute("aria-pressed"), "true");
    assert.equal(await identity.getAttribute("aria-pressed"), "true");
    await waitSaved(() => identity.click());
    assert.deepEqual(current().subject_usages[0].pictureBindingIds, ["P_LOOK"]);
    await waitSaved(() => look.click());
    await open(true);
    assert.equal(await identity.getAttribute("aria-pressed"), "false");
    assert.equal(await look.getAttribute("aria-pressed"), "false");
    assert.equal(current().subject_usages[0].pictureBindingMode, "explicit");
    assert.deepEqual(current().subject_usages[0].pictureBindingIds, []);
    await waitSaved(() => references.getByRole("button", { name: "沿用 Subject 默认图片" }).click());
    await references.locator('[data-studio-shot-binding="P_ID"][aria-pressed="true"]').waitFor();
    assert.equal(current().subject_usages[0].pictureBindingMode, "default");
    assert.deepEqual(current().keyframes, initial.shots[0].keyframes);
    assert.deepEqual(saved().shots[1], initial.shots[1]);
    assert.deepEqual(saved().subject_registry, initial.subject_registry);
    assert.equal(writes.length, 9);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, writes: writes.length, sqlite: true, keyframeAndSiblingUnchanged: true }));
} finally {
    await browser?.close();
    await server?.close();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
}
