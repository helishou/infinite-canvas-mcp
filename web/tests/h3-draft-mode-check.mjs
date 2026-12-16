// From web: CANVAS_CHROMIUM=/path/to/chromium node --import ../backend/node_modules/tsx/dist/loader.mjs tests/h3-draft-mode-check.mjs
import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../../backend/src/db.ts";
import { EpisodeProductionService } from "../../backend/src/drama/production.ts";
import { directorHash } from "../../backend/src/drama/director.ts";

const db = new BackendDatabase(":memory:");
const id = "draft-mode";
const canvas = new EpisodeProductionService(db, undefined, undefined, true);
const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] },
    segments: ["seg-a", "seg-b"].map(id => ({ id, shot_ids: [], mode: "T2VA" })),
};
const draft = emptyEpisodeProduction();
draft.director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
    source, sourceHash: directorHash(source), artifacts: [], shotInputs: {}, assets: {}, boundaries: [], modules: {}, workflow: {}, unresolved: [], executionAuthorized: false };
db.createCanvasProject({ id, connections: [], nodes: [{ id: "h3", type: "minimax-h3:video", width: 2600, height: 1100,
    metadata: { productionOwnerKind: "canvas", productionOwnerId: id,
        segments: ["a", "b"].map(key => ({ id: key, taskMode: "t2v", mode: "t2v", duration: 5, prompt: "Synthetic prompt",
            productionClipProjection: { targetId: "seg-" + key }, results: [{ storageKey: "history-" + key }] })) } }] });
db.db.prepare("INSERT INTO canvas_productions (project_id, revision, draft_json, published_version, updated_at) VALUES (?, 1, ?, 0, ?)")
    .run(id, JSON.stringify(draft), new Date().toISOString());
const server = await createServer({ root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { entries: ["tests/h3-quality-workbench.html"], include: ["lucide-react"] } });
let browser;
try {
    await server.listen();
    browser = await chromium.launch({ headless: true, executablePath: process.env.CANVAS_CHROMIUM || process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    const errors = [], updates = [];
    page.on("pageerror", error => errors.push(error.message));
    db.onCanvasCommit(commit => updates.push(...commit.productionUpdates || []));
    await page.route("http://127.0.0.1:17370/**", route => route.fulfill({ status: 503, json: { ok: false } }));
    await page.route("**/synthetic-h3-quality/**", async route => {
        if (route.request().method() === "GET") return route.fulfill({ json: db.getCanvasProject(id) });
        const { revision, ops } = route.request().postDataJSON();
        const receipt = db.applyCanvasProjectOperations(id, revision, ops, { operationId: "browser-" + revision, source: { kind: "browser", clientId: id } });
        return route.fulfill({ json: { operations: receipt.operations, revision: receipt.revision } });
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/tests/h3-quality-workbench.html?case=${id}`);
    const active = mode => page.locator(`.nfh3-mode-grid button.active[data-mode="${mode}"]`).waitFor();
    await active("t2v");
    assert.equal(canvas.getForRead(id).revision, 1);
    let revision = 1;
    for (const [mode, authored] of [["i2v", "I2VA"], ["fl2v", "FL2VA"], ["ref2va", "Ref2VA"], ["t2v", "T2VA"]]) {
        await Promise.all([page.waitForResponse(response => response.url().endsWith("/ops") && response.ok()),
            page.locator(`.nfh3-mode-grid button[data-mode="${mode}"]`).click()]);
        await active(mode);
        const saved = canvas.getForRead(id);
        assert.equal(saved.revision, ++revision);
        assert.deepEqual(saved.draft.director.source.segments.map(segment => segment.mode), [authored, "T2VA"]);
        assert.equal(saved.draft.director.sourceHash, directorHash(saved.draft.director.source));
        const clips = db.getCanvasProject(id).nodes[0].metadata.segments;
        assert.deepEqual(clips.map(segment => segment.taskMode), [mode, "t2v"]);
        assert.deepEqual(clips.map(segment => segment.results[0].storageKey), ["history-a", "history-b"]);
        await page.reload();
        await active(mode);
        assert.equal(canvas.getForRead(id).revision, revision);
    }
    assert.deepEqual(updates, [2, 3, 4, 5].map(revision => ({ entityId: id, revision })));
    assert.deepEqual(errors, []);
    console.log("PASS: H3 mode buttons → browser delta → SQLite canvas and Studio draft; four reloads preserve history");
} finally {
    await browser?.close();
    await server.close();
    db.close();
}
