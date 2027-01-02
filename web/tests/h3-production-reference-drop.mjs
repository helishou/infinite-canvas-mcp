import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { directorModules, directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

const directory = mkdtempSync(path.join(os.tmpdir(), "h3-reference-drop-"));
process.env.INFINITE_CANVAS_DATA_DIR = directory;
process.env.INFINITE_CANVAS_MEDIA_DIR = path.join(directory, "media");
const require = createRequire(new URL("../../backend/package.json", import.meta.url));
const express = require("express"), sharp = require("sharp");
const { BackendDatabase } = await import("../../backend/src/db.ts");
const { BackendEventBus } = await import("../../backend/src/events.ts");
const { createStores } = await import("../../backend/src/stores/index.ts");
const { EpisodeProductionService } = await import("../../backend/src/drama/production.ts");
const { productionCanvasContext } = await import("../../backend/src/drama/production-canvas.ts");
const { directorHash } = await import("../../backend/src/drama/director.ts");
const { registerDramaProductionRoutes } = await import("../../backend/src/server/drama-production-routes.ts");
const { registerCanvasProjectHttpRoutes } = await import("../../backend/src/server/canvas-project-http-routes.ts");
const { createLogger } = await import("../../backend/src/logger.ts");
const { H3RunPlanner } = await import("../../backend/src/canvas/h3-run-planner.ts");
const { ensurePictureTagsForBindings } = await import("../../backend/src/drama/production-edit/prompt.ts");
const { characterGroupBindings, compileReferenceSubmission } = await import("@basketikun/canvas-agent/reference-contract");
const db = new BackendDatabase(path.join(directory, "fixture.sqlite"));
const stores = createStores(db), events = new BackendEventBus();
const canvasNotices = [], sourceNotices = [];
db.onCanvasCommit(commit => canvasNotices.push(commit));
events.subscribe(event => { if (event.type === "drama-production.updated") sourceNotices.push(event); });
const surface = process.argv.find(arg => arg.startsWith("--surface="))?.split("=")[1] || "workbench";
const standalone = surface === "standalone";
const canvasId = "overlay-test-main", episodeId = "fixture", dramaId = "series";
const productionOwner = standalone ? canvasId : episodeId;
const epoch = "2026-01-01T00:00:00Z";
const folder = { id: dramaId, name: "测试剧目", isDrama: true, createdAt: epoch };
const episode = { id: episodeId, dramaId, title: "第四集", episodeNumber: 4, synopsis: "", fullPlot: "测试", canvasId };
const prompt = [
    "subject_definitions:\n山景在 <Picture 1>，蓝色道具在 <Picture 2>。",
    "summary:\n演员登山。",
    "retention_analysis:\n只保留画面参考。",
    "detailed_description:\n[Shot 1] 山上的风很大。[Shot 2] 她抬头。",
    "overall_soundscape:\n风声。",
    "non_diegetic_music:\n无。",
].join("\n");
const refs = ["mountain", "prop", "blocking", "alternate", "extra"];
const ref = (key, role, label = key) => ({ id: key, assetId: key, mediaType: "image", role, usage: "reference",
    label, storageKey: "image:" + key, enabled: true, tags: [] });
const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    shots: ["s1", "s2", "s3", "s4"].map((id, i) => ({ id, scene_id: "SC_RIVER", timeline_id: "main", story_order: i, duration_frames: 72,
        visual: "演员登山", subject_usages: [], utterance_refs: [], keyframes: [], reference_requirements: [] })),
    segments: [{ id: "a", shot_ids: ["s1", "s2"], mode: "Ref2VA" }, { id: "b", shot_ids: ["s3", "s4"], mode: "Ref2VA" }],
    scene_registry: [{ id: "SC_RIVER", name: "山上" }], script_scenes: [{ id: "SC_RIVER", scene_id: "SC_RIVER", scene_name: "山上", text: "", beat_ids: [] }],
    subject_registry: [], character_registry: [], asset_plan: [], asset_cards: [], utterances: [],
    ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
};
const director = directorProductionSchema.parse({ schemaVersion: 1,
    engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "4.3.9" },
    source, sourceHash: directorHash(source),
    modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
    artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
});
let api;
try {
    db.upsertCanvasFolder(folder);
    db.createCanvasProject({ id: canvasId, title: "H3 reference drag", revision: 0, nodes: [], connections: [], viewport: { x: 0, y: 0, k: 0.5 } });
    if (!standalone) {
        db.upsertDramaEpisode(episode);
        db.updateDramaEpisode(episodeId, { canvasId });
    }
    for (const [i, key] of refs.entries()) {
        const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: ["green","blue","orange","red","purple"][i] } }).png().toBuffer();
        stores.media.store(png, { storageKey: "image:" + key, name: key + ".png", mimeType: "image/png", category: "input" });
    }
    const service = new EpisodeProductionService(db, events, directory, standalone, () => {});
    const seed = await service.edit(productionOwner, { operationId: "fixture", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const [left, right] = seed.draft.clipGroups;
    const project = () => db.getCanvasProject(canvasId);
    const row = group => project().nodes.find(node => node.id === group.nodeId).metadata.segments.find(segment => segment.id === group.segmentId);
    const a = ref("blocking", "blocking", "frame composition");
    const targetRefs = [ref("mountain", "scene"), ref("prop", "prop")];
    let resetSequence = 0;
    // Each theme starts with a freshly authored prompt and reference list.
    // Runtime writes deliberately preserve pending citation witnesses, so a
    // fixture reset must explicitly discard the previous theme's witness.
    const freshProjection = group => {
        const { referencePromptBaseline: _prior, ...projection } = row(group).productionClipProjection || {};
        return projection;
    };
    const reset = () => db.applyCanvasProjectOperations(canvasId, undefined, [
        { type: "update_node", id: left.nodeId, patch: { position: { x: 390, y: 140 }, width: 2600, height: 905 } },
        { type: "update_h3_segment", nodeId: left.nodeId, segmentId: left.segmentId, patch: { prompt, referenceBindings: [a], referenceOrder: [a.id], h3CharacterGroups: {}, referencePromptBaseline: null, productionClipProjection: freshProjection(left) } },
        { type: "update_h3_segment", nodeId: right.nodeId, segmentId: right.segmentId, patch: { prompt, referenceBindings: targetRefs, referenceOrder: targetRefs.map(item => item.id), referencePromptBaseline: null, productionClipProjection: freshProjection(right) } },
    ], { operationId: "reset-" + (++resetSequence), runtimeWrite: true, source: { kind: "system" } });
    reset();
    db.applyCanvasProjectOperations(canvasId, undefined, ["alternate", "extra"].map((key, index) => ({
        type: "add_node", id: key, nodeType: "image", title: key, position: { x: 550 + index * 240, y: 4 }, width: 180, height: 125,
        metadata: { storageKey: "image:" + key, url: "/media/image:" + key },
    })), { operationId: "pickable-fixtures", runtimeWrite: true, source: { kind: "system" } });
    const app = express();
    app.use(express.json());
    const productionPath = standalone ? "/canvas/projects/" + canvasId + "/production" : "/drama/episodes/" + episodeId + "/production";
    // Observe the real durable revision at the HTTP response boundary. A
    // separate browser canvas write (e.g. a loaded image's layout) may commit
    // while Playwright forwards/decodes that response; it is not part of this
    // owner edit and must not change which revision its notice acknowledges.
    app.post(productionPath + "/ops", (_req, res, next) => {
        const json = res.json.bind(res);
        res.json = body => {
            res.setHeader("x-fixture-canvas-revision", String(project().revision));
            return json(body);
        };
        next();
    });
    let oldValidator = false;
    app.post(productionPath + "/ops", (req, res, next) => {
        if (!oldValidator || !req.body?.ops?.[0]?.canvasEdit) return next();
        res.status(400).json({ ok: false, error: JSON.stringify([{
            code: "unrecognized_keys", keys: ["canvasEdit"], path: ["ops", 0],
            message: "Unrecognized key(s) in object: 'canvasEdit'",
        }]) });
    });
    registerDramaProductionRoutes(app, service, undefined, standalone ? "/canvas/projects/:episodeId/production" : undefined);
    registerCanvasProjectHttpRoutes(app, { db, stores, events, getSelectionRealtime: () => undefined, logger: createLogger("fixture") });
    api = app.listen(0, "127.0.0.1");
    await once(api, "listening");
    const base = "http://127.0.0.1:" + api.address().port;
    const writes = [];
    // Inject a genuine competing SQLite commit between the editor's GET and
    // the first production POST; neither response nor revision is mocked.
    let interfereWithStoryboard, advanceCanvasAfterOwnerResponse;
    {
        const loaded = new Set();
        await checkCanvasSurface(project(), async ({ page, canvas, theme, reopen }) => {
            page.setDefaultTimeout(20000);
            const node = canvas.locator('[data-node-id="' + left.nodeId + '"]').first();
            await node.click({ position: { x: 35, y: 15 } });
            const grid = group => node.locator('.minimax-ref-grid[data-segment-id="' + group.segmentId + '"]');
            const cells = group => grid(group).locator(".minimax-ref-clip.has-ref");
            const errors = [];
            await page.exposeFunction("recordH3EditError", message => errors.push(message));
            await page.evaluate(() => window.addEventListener("minimax-h3:production-edit-error", e => window.recordH3EditError(e.detail?.message)));
            const waitForWrite = async (count, source = "production:clip-references", destination = right) => {
                for (let i = 0; i < 70 && writes.length < count; i++) await new Promise(resolve => setTimeout(resolve, 100));
                assert.deepEqual(errors, [], "reference drag reported an error");
                assert.equal(writes.length, count, "expected one owner write; notices: " + (await page.locator(".ant-message-notice").allTextContents()).join("; "));
                assert.equal(writes.at(-1).status, 200, JSON.stringify(writes.at(-1)?.body));
                const notice = canvasNotices.findLast(commit => commit.source.clientId === source);
                assert.equal(notice.projectId, canvasId);
                assert.equal(notice.revision, writes.at(-1).canvasRevision,
                    "owner notice must match the actual canvas revision at its HTTP response");
                assert.ok(notice.revision > writes.at(-1).request.ops[0].canvasEdit.expectedCanvasRevision,
                    "the notice must come from this edit, not an earlier edit with the same client ID");
                const persisted = db.readCanvasChanges(canvasId, notice.baseRevision);
                assert.equal(persisted.reset, false);
                assert.equal(persisted.revision, project().revision);
                assert.deepEqual(persisted.commits[0], JSON.parse(JSON.stringify({
                    projectId: notice.projectId, operationId: notice.operationId, baseRevision: notice.baseRevision,
                    revision: notice.revision, source: notice.source, operations: notice.operations,
                    operationResults: notice.operationResults, updatedAt: notice.updatedAt,
                })), "the notification is the durable commit, even if an independent edit advances the canvas");
                assert.ok(notice.operations.length > 0 && notice.operations.every(op => op.nodeId === destination.nodeId && op.segmentId === destination.segmentId));
                const sourceNotice = sourceNotices.at(-1);
                assert.equal(sourceNotice.entityId, productionOwner);
                assert.equal(sourceNotice.payload.revision, writes.at(-1).body.production.revision);
            };
            // Reproduce the old Backend replying to the new editor's atomic POST.
            const noticeCount = () => canvasNotices.filter(event => String(event.source.clientId || "").startsWith("production:clip-")).length + sourceNotices.length;
            const oldWrites = writes.length, beforeNotices = noticeCount();
            const rejectedSource = structuredClone(service.get(productionOwner).draft);
            const rejectedTarget = structuredClone({ bindings: row(right).referenceBindings, prompt: row(right).prompt, shots: row(right).storyboardShots });
            oldValidator = true;
            try {
                await cells(left).first().dragTo(grid(right).locator(".minimax-ref-clip.is-empty").first());
                await page.getByText(/前后端版本不一致/).waitFor();
                await page.waitForFunction(() => document.querySelector(".ant-message-notice")?.textContent?.includes("这次 H3 修改未保存"));
                assert.equal(writes.length, oldWrites + 1, "one rejected request, no downgrade or retry");
                assert.equal(writes.at(-1).status, 400);
                assert.ok(writes.at(-1).request.ops[0].canvasEdit, "the rejected write retains the full ownership/revision address");
                assert.equal(noticeCount(), beforeNotices, "no scoped production or Canvas commit");
                assert.deepEqual(service.get(productionOwner).draft, rejectedSource);
                assert.deepEqual({ bindings: row(right).referenceBindings, prompt: row(right).prompt, shots: row(right).storyboardShots }, rejectedTarget);
                await page.waitForFunction(() => !document.querySelector(".ant-message-notice")?.textContent?.includes("前后端版本不一致"));
                assert.equal(writes.length, oldWrites + 1, "there was no background resubmission");
                errors.length = 0;
                console.log("PASS", theme, "mixed Backend: one rejected POST, no write or fallback");
            } finally { oldValidator = false; }
            const start = writes.length;
            const sourceBefore = structuredClone(row(left).referenceBindings);
            const targetShotsBefore = structuredClone(row(right).storyboardShots);
            const editorial = ({ prompt, referenceBindings, referenceOrder, storyboardShots, productionClipProjection, resultStorageKey }) =>
                ({ prompt, referenceBindings, referenceOrder, storyboardShots, productionClipProjection, resultStorageKey });
            const sourceClipBefore = structuredClone(editorial(row(left)));
            const settingsBefore = structuredClone(service.get(productionOwner).draft.settings);
            await cells(left).first().dragTo(grid(right).locator(".minimax-ref-clip.is-empty").first());
            await waitForWrite(start + 1);
            assert.deepEqual(row(left).referenceBindings, sourceBefore, "cross-Clip drag copies, never moves");
            assert.deepEqual(row(right).referenceBindings.map(ref => [ref.storageKey, ref.role]), [["image:mountain", "scene"], ["image:prop", "prop"], ["image:blocking", "blocking"]]);
            const newId = row(right).referenceBindings[2].id;
            assert.notEqual(newId, a.id);
            assert.deepEqual(writes.at(-1).request.ops[0].additions.map(ref => ref.id), [newId],
                "dragging one new image must not turn the two existing projected references into source additions");
            assert.deepEqual(row(right).storyboardShots, targetShotsBefore, "copying a reference does not touch formal Shot timing");
            // Reload to prove that the drag did not just mutate a temporary grid.
            await reopen();
            await page.evaluate(() => window.addEventListener("minimax-h3:production-edit-error", e => window.recordH3EditError(e.detail?.message)));
            const rebuiltNode = canvas.locator('[data-node-id="' + left.nodeId + '"]').first();
            await rebuiltNode.click({ position: { x: 35, y: 15 } });
            const rightGrid = rebuiltNode.locator('.minimax-ref-grid[data-segment-id="' + right.segmentId + '"]');
            // Deterministic response/delta interleaving: an independent node
            // move can finish after this owner edit and before its receipt
            // arrives in the browser. Both commits must be retained.
            const independentNode = project().nodes.find(node => node.id === "extra");
            const movedPosition = { ...independentNode.position, x: independentNode.position.x + 1 };
            advanceCanvasAfterOwnerResponse = () => db.applyCanvasProjectOperations(canvasId, Number(project().revision), [
                { type: "update_node", id: independentNode.id, patch: { position: movedPosition } },
            ], { operationId: "post-reorder-layout-" + theme, source: { kind: "system", clientId: "fixture:independent-layout" } });
            await rightGrid.locator(".minimax-ref-clip.has-ref").nth(1).dragTo(rightGrid.locator(".minimax-ref-clip.has-ref").first());
            await waitForWrite(start + 2);
            assert.equal(advanceCanvasAfterOwnerResponse, undefined);
            assert.ok(project().revision > writes.at(-1).canvasRevision);
            assert.deepEqual(project().nodes.find(node => node.id === independentNode.id).position, movedPosition);
            assert.deepEqual(row(right).referenceOrder, ["prop", "mountain", newId]);
            assert.equal(writes.at(-1).request.ops[0].additionsMode, undefined, "reorder only changes source order");
            assert.match(row(right).prompt, /山景在 <Picture 2>，蓝色道具在 <Picture 1>/);
            assert.deepEqual(compileReferenceSubmission(project(), row(right)).references.map(item => [item.ordinal, item.id]), [[1, "prop"], [2, "mountain"], [3, newId]]);
            const storyboard = rebuiltNode.locator('.minimax-storyboard-lane[data-segment-id="' + right.segmentId + '"]');
            const handle = storyboard.getByRole("separator", { name: "调整相邻分镜时长" }).first();
            await handle.waitFor();
            const bounds = await handle.boundingBox();
            await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
            await page.mouse.down();
            await page.mouse.move(bounds.x + bounds.width / 2 + 25, bounds.y + bounds.height / 2, { steps: 5 });
            await page.mouse.up();
            await waitForWrite(start + 3, "production:clip-storyboard");
            assert.equal(writes.at(-1).request.ops[0].type, "replace_director_clip_storyboard");
            assert.notEqual(row(right).storyboardShots[0].duration, targetShotsBefore[0].duration);
            assert.deepEqual(editorial(row(left)), sourceClipBefore, "editing the target does not rewrite the other Clip's authored or generated input");
            const reloaded = service.get(productionOwner);
            assert.deepEqual(reloaded.draft.settings, settingsBefore);
            assert.deepEqual(reloaded.draft.director.source.segments.find(segment => segment.id === "b").referenceOverrides.order, ["prop", "mountain", newId]);
            assert.equal(reloaded.draft.director.source.shots.find(shot => shot.id === "s3").duration_frames,
                Math.round(row(right).storyboardShots[0].duration * 24));
            assert.equal(row(right).storyboardShots.reduce((total, shot) => total + shot.duration, 0), 6);
            assert.match(row(right).prompt, /山景在 <Picture 2>，蓝色道具在 <Picture 1>/, "a Shot timing edit must leave Picture identities unchanged");
            const pickNode = key => canvas.locator('[data-node-id="' + key + '"]').first().click();
            const oldProp = row(right).referenceBindings.find(ref => ref.id === "prop");
            await rightGrid.locator(".minimax-ref-clip.has-ref").first().dblclick();
            await page.getByRole("button", { name: "从画布替换" }).click();
            await page.getByRole("button", { name: /从画布选择参考/ }).waitFor();
            await pickNode("alternate");
            await waitForWrite(start + 4);
            const replacement = row(right).referenceBindings.find(ref => ref.id === "prop");
            assert.deepEqual([replacement.storageKey, replacement.role], ["image:alternate", oldProp.role]);
            assert.deepEqual(writes.at(-1).request.ops.map(op => op.type), ["set_segment_reference_policy"],
                "replacing an image referenced in the prompt must not require a prompt edit");
            assert.match(row(right).prompt, /山景在 <Picture 2>，蓝色道具在 <Picture 1>/,
                "reference changes do not silently rewrite authored instructions");
            assert.equal(await page.getByRole("dialog", { name: "修改参考图与提示词" }).count(), 0);
            assert.deepEqual(row(right).referenceOrder, ["prop", "mountain", newId]);
            // Picking focuses the source node; reopen at the fixture viewport
            // before testing a different slot and verify the replacement was persisted.
            await reopen();
            const target = canvas.locator('[data-node-id="' + left.nodeId + '"]').first();
            await target.click({ position: { x: 35, y: 15 } });
            const addGrid = target.locator('.minimax-ref-grid[data-segment-id="' + right.segmentId + '"]');
            await addGrid.locator(".minimax-ref-clip.has-ref").first().getByText("alternate", { exact: false }).waitFor();
            const addSlot = addGrid.locator(".minimax-ref-clip.is-empty").first();
            const dock = canvas.locator("[data-canvas-zoom-controls]");
            const offscreen = await addSlot.evaluate(el => {
                const rect = el.getBoundingClientRect(), surface = el.closest("[data-canvas-project-id]").getBoundingClientRect();
                return rect.right > surface.right || rect.bottom > surface.bottom;
            });
            if (offscreen) await dock.getByRole("button", { name: /总览全部节点|Fit all nodes/ }).click();
            // The reference grid shrinks after fit-to-canvas. Use the actual slot center,
            // not a fixed point that can land below a short scaled slot.
            await addSlot.click();
            await page.getByRole("button", { name: /从画布选择参考/ }).waitFor();
            await pickNode("extra");
            await waitForWrite(start + 5);
            assert.deepEqual(compileReferenceSubmission(project(), row(right)).references.map(item => item.storageKey),
                ["image:alternate", "image:mountain", "image:blocking", "image:extra"]);
            const savedOverrides = service.get(productionOwner).draft.director.source.segments.find(segment => segment.id === "b").referenceOverrides;
            assert.deepEqual(savedOverrides.order, row(right).referenceOrder);
            await reopen();
            const fresh = canvas.locator('[data-node-id="' + left.nodeId + '"]').first();
            await fresh.click({ position: { x: 35, y: 15 } });
            await fresh.locator('.minimax-ref-grid[data-segment-id="' + right.segmentId + '"]').locator(".minimax-ref-clip.has-ref").nth(3).waitFor();
            assert.equal(writes.length, start + 5, "reload must not write references again");
            const freshGrid = fresh.locator('.minimax-ref-grid[data-segment-id="' + right.segmentId + '"]');
            const fourthRef = freshGrid.locator(".minimax-ref-clip.has-ref").nth(3);
            if (await fourthRef.evaluate(el => {
                const rect = el.getBoundingClientRect(), surface = el.closest("[data-canvas-project-id]").getBoundingClientRect();
                return rect.right > surface.right || rect.bottom > surface.bottom;
            })) await dock.getByRole("button", { name: /总览全部节点|Fit all nodes/ }).click();
            await fourthRef.dblclick();
            const editor = page.getByRole("dialog", { name: "参考素材职责" });
            const remove = editor.getByRole("button", { name: "去除素材" });
            const beforeRemoval = structuredClone(editorial(row(right)));
            oldValidator = true;
            try {
                await remove.click();
                await page.getByText(/前后端版本不一致/).waitFor();
                assert.equal(writes.length, start + 6);
                assert.equal(writes.at(-1).status, 400);
                assert.deepEqual(editorial(row(right)), beforeRemoval, "a rejected removal leaves the committed Clip intact");
            } finally { oldValidator = false; }
            // Retry using the same open reference editor. Do not reselect or reopen the image after a rejection.
            await remove.click();
            await waitForWrite(start + 7);
            await editor.waitFor({ state: "hidden" });
            await reopen();
            const afterDelete = canvas.locator('[data-node-id="' + left.nodeId + '"]').first();
            await afterDelete.click({ position: { x: 35, y: 15 } });
            const finalGrid = afterDelete.locator('.minimax-ref-grid[data-segment-id="' + right.segmentId + '"]');
            await finalGrid.locator(".minimax-ref-clip.has-ref").nth(2).waitFor();
            assert.equal(await finalGrid.locator(".minimax-ref-clip.has-ref").count(), 3);
            assert.deepEqual(compileReferenceSubmission(project(), row(right)).references.map(item => item.storageKey),
                ["image:alternate", "image:mountain", "image:blocking"]);
            assert.deepEqual(row(right).storyboardShots, beforeRemoval.storyboardShots);
            assert.equal(row(right).prompt, beforeRemoval.prompt);
            assert.equal(writes.length, start + 7, "reload must not resubmit the removal");
            assert.deepEqual(editorial(row(left)), sourceClipBefore);
            // A Clip-level keyframe can be part of the actual prompt submission without owning any Shot.
            // It should be visible on the upper track, without creating or filling a Shot or renumbering references.
            const clipFrame = { ...ref("extra", "keyframe"), usage: "first_frame" };
            const anchorInput = { referenceBindings: [a, clipFrame], referenceOrder: [a.id, clipFrame.id] };
            const authored = "同轴接续，保留原镜头。";
            anchorInput.prompt = ensurePictureTagsForBindings(authored,
                compileReferenceSubmission(project(), { ...row(left), ...anchorInput, prompt: "" }).references);
            db.applyCanvasProjectOperations(canvasId, undefined, [
                { type: "update_h3_segment", nodeId: left.nodeId, segmentId: left.segmentId, patch: anchorInput },
            ], { operationId: "clip-frame-" + theme, runtimeWrite: true, source: { kind: "system" } });
            const beforeInspect = structuredClone(editorial(row(left)));
            const referencesBeforeInspect = compileReferenceSubmission(project(), row(left)).references.map(({ id, ordinal }) => [id, ordinal]);
            await reopen();
            const anchorNode = canvas.locator('[data-node-id="' + left.nodeId + '"]').first();
            await anchorNode.click({ position: { x: 35, y: 15 } });
            const header = anchorNode.locator('.minimax-storyboard-controls[data-segment-id="' + left.segmentId + '"]');
            const badge = header.locator('button.minimax-clip-frame-anchor[data-reference-binding-id="' + clipFrame.id + '"]');
            await badge.waitFor();
            assert.match(await badge.innerText(), /Clip 首帧.*未绑定分镜/);
            const slotLane = anchorNode.locator('.minimax-storyboard-lane[data-segment-id="' + left.segmentId + '"]');
            assert.equal(await slotLane.locator('.minimax-storyboard-card.is-empty').count(), beforeInspect.storyboardShots.length);
            await badge.click();
            await editor.waitFor();
            assert.equal(writes.length, start + 7, "opening a Clip keyframe from the track is read-only");
            assert.deepEqual(editorial(row(left)), beforeInspect);
            assert.deepEqual(compileReferenceSubmission(project(), row(left)).references.map(({ id, ordinal }) => [id, ordinal]), referencesBeforeInspect);
            const sourceBeforeDetach = structuredClone(service.get(productionOwner).draft.director.source.shots);
            if (theme === "dark") {
                await remove.click();
                await editor.waitFor({ state: "hidden" });
            } else {
                await page.keyboard.press("Escape");
                await editor.waitFor({ state: "hidden" });
                const grid = anchorNode.locator('.minimax-ref-grid[data-segment-id="' + left.segmentId + '"]');
                await grid.locator(".minimax-ref-clip.has-ref").filter({ hasText: "extra" }).getByTitle("移除参考").click();
            }
            await waitForWrite(start + 8, "production:clip-storyboard", left);
            const [detach] = writes.at(-1).request.ops;
            assert.deepEqual(detach.removedStoryboardBindingIds, [clipFrame.id]);
            assert.deepEqual(detach.shots, []);
            assert.deepEqual(service.get(productionOwner).draft.director.source.shots, sourceBeforeDetach);
            assert.deepEqual(row(left).storyboardShots, beforeInspect.storyboardShots);
            assert.deepEqual(row(left).referenceOrder, [a.id]);
            const remaining = compileReferenceSubmission(project(), row(left)).references;
            assert.deepEqual(remaining.map(({ id }) => id), [a.id]);
            assert.equal(row(left).prompt, ensurePictureTagsForBindings(authored, remaining));
            assert.ok(stores.media.meta(clipFrame.storageKey), "detach does not delete shared media");
            await reopen();
            await anchorNode.click({ position: { x: 35, y: 15 } });
            assert.equal(await badge.count(), 0);
            assert.equal(await anchorNode.locator('.minimax-ref-grid[data-segment-id="' + left.segmentId + '"] .minimax-ref-clip.has-ref').count(), 1);
            // Two editable slots can use the same stored image when formal binding IDs
            // differ. The automatically generated Picture legend must not block deletion.
            const outfit = { id: "day", pictureBindingId: "look:day", name: "常服", role: "character_turnaround",
                storageKey: "image:extra", url: "/media/image%3Aextra", enabled: true };
            const hero = { id: "hero-group", characterNodeId: "hero", characterName: "陆沉", outfits: [outfit], outfitEnabled: true };
            const lookId = characterGroupBindings(hero)[0].id;
            const duplicate = { ...ref("extra", "identity", "重复身份图"), id: "duplicate-identity", pictureBindingId: "identity:day", subjectId: "hero" };
            const identityInput = { referenceBindings: [duplicate, a], referenceOrder: [lookId, duplicate.id, a.id], h3CharacterGroups: { [hero.id]: hero } };
            const identityBody = "沿着 <Picture 3> 的构图拍摄。";
            const staged = compileReferenceSubmission(project(), { ...row(left), ...identityInput, prompt: "" }).references;
            assert.deepEqual(staged.map(item => item.id), [lookId, duplicate.id, a.id]);
            db.applyCanvasProjectOperations(canvasId, undefined, [
                ...(theme === "light" ? [{ type: "add_node", id: "hero", nodeType: "character", title: "陆沉", position: { x: 25, y: 500 }, width: 240, height: 300,
                    metadata: { characterImages: [outfit] } }] : []),
                { type: "update_h3_segment", nodeId: left.nodeId, segmentId: left.segmentId,
                    patch: { ...identityInput, prompt: ensurePictureTagsForBindings(identityBody, staged) } },
            ], { operationId: "duplicate-identity-" + theme, runtimeWrite: true, source: { kind: "system" } });
            await reopen();
            await anchorNode.click({ position: { x: 35, y: 15 } });
            const identityGrid = anchorNode.locator('.minimax-ref-grid[data-segment-id="' + left.segmentId + '"]');
            await identityGrid.locator(".minimax-ref-clip.has-ref").nth(1).getByTitle("移除参考").click();
            await waitForWrite(start + 9, "production:clip-references", left);
            assert.deepEqual(writes.at(-1).request.ops[0].excluded.map(item => item.id), [duplicate.id]);
            assert.deepEqual(row(left).referenceBindings.map(item => item.id), [a.id]);
            const identityRemaining = compileReferenceSubmission(project(), row(left)).references;
            assert.deepEqual(identityRemaining.map(item => item.id), [lookId, a.id]);
            assert.equal(row(left).prompt, ensurePictureTagsForBindings(identityBody.replace("Picture 3", "Picture 2"), identityRemaining));
            assert.ok(stores.media.meta(outfit.storageKey), "removing a separate reference preserves the shared image");
            await reopen();
            await anchorNode.click({ position: { x: 35, y: 15 } });
            assert.equal(await identityGrid.locator(".minimax-ref-clip.has-ref").count(), 2);
            const required = identityGrid.locator(".minimax-ref-clip.has-ref").nth(1);
            await required.getByTitle("移除参考").click();
            await waitForWrite(start + 10, "production:clip-references", left);
            assert.equal(await page.getByRole("dialog", { name: "修改参考图与提示词" }).count(), 0);
            assert.match(row(left).prompt, /沿着 <Picture 2> 的构图拍摄/);
            const preflight = new H3RunPlanner(stores).preview({ projectId: canvasId, nodeId: left.nodeId, segmentId: left.segmentId });
            assert.equal(preflight.ready, false);
            assert.ok(preflight.diagnostics.some(issue => issue.code === "prompt_reference_identity_changed"), JSON.stringify(preflight.diagnostics));
            console.log("PASS", standalone ? "Standalone Canvas" : "Workbench Canvas overlay", theme, "copy, role, reload, reorder, prompt, formal storyboard timing, replace, add, remove and Clip keyframe");
            // v2 does not require a legacy shotInputs row for every Shot. Use
            // the exact timed lane, not the ordinary reference grid. Test
            // generate and skip with the same explicit archived image operation.
            const mode = theme === "light" ? "generate" : "skip";
            await service.edit(productionOwner, { operationId: "shot-mode-" + theme,
                expectedRevision: service.get(productionOwner).revision,
                ops: [{ type: "set_settings", patch: { storyboardImageMode: mode } }] });
            // Use an authored valid Picture map: the older fixture initially
            // has only one blocking ref and a deliberately mismatched 2-picture prompt.
            // A genuine no-op roundtrip must preserve a valid body's citations.
            const shotPrompt = "沿着 <Picture 1> 的站位构图拍摄。";
            const { referencePromptBaseline: _oldBaseline, ...shotProjection } = row(left).productionClipProjection;
            db.applyCanvasProjectOperations(canvasId, undefined, [{
                type: "update_h3_segment", nodeId: left.nodeId, segmentId: left.segmentId,
                patch: { prompt: ensurePictureTagsForBindings(shotPrompt, compileReferenceSubmission(project(), { ...row(left), prompt: "" }).references),
                    productionClipProjection: shotProjection, referencePromptBaseline: null },
            }], { operationId: "shot-valid-prompt-" + theme, runtimeWrite: true, source: { kind: "system" } });
            const beforeShots = structuredClone(service.get(productionOwner).draft.director.source.shots);
            const beforeOther = structuredClone(row(right));
            const beforeOrdinary = structuredClone(row(left).referenceBindings);
            const oldBindingKeys = beforeOrdinary.map(binding => binding.id);
            const oldHero = structuredClone(row(left).h3CharacterGroups);
            const beforePrompt = row(left).prompt;
            const findShot = id => service.get(productionOwner).draft.director.source.shots.find(shot => shot.id === id);
            const shotMedia = id => {
                const record = service.get(productionOwner).draft.director;
                return record.assets[findShot(id).keyframes[0]?.assetId]?.storageKey;
            };
            const savedTrack = () => row(left).storyboardShots;
            const laneFor = () => canvas.locator('[data-node-id="' + left.nodeId + '"]').first().locator('.minimax-storyboard-lane[data-segment-id="' + left.segmentId + '"]');
            const shotCell = id => laneFor().locator('[data-storyboard-id="' + id + '"]');
            const openShotTrack = async () => {
                await reopen();
                await canvas.locator('[data-node-id="' + left.nodeId + '"]').first().click({ position: { x: 35, y: 15 } });
                await laneFor().waitFor();
                const dock = canvas.locator("[data-canvas-zoom-controls]");
                await dock.getByRole("button", { name: /总览全部节点|Fit all nodes/ }).click();
                await page.waitForTimeout(350);
            };
            const verifyTrack = async expected => {
                assert.deepEqual(savedTrack().map(slot => [slot.id, slot.duration]), beforeShots.slice(0,2).map(shot => [shot.id, shot.duration_frames / 24]));
                for (const [id, key] of Object.entries(expected)) {
                    const slot = savedTrack().find(slot => slot.id === id);
                    assert.equal(shotMedia(id), key);
                    assert.equal(row(left).referenceBindings.find(binding => binding.id === slot.referenceBindingId)?.storageKey, key);
                    const cell = shotCell(id);
                    await cell.locator("img").waitFor({ state: key ? "visible" : "detached" });
                    if (key) assert.ok(decodeURIComponent(await cell.locator("img").getAttribute("src")).includes(key));
                }
                assert.equal(service.get(productionOwner).draft.settings.storyboardImageMode, mode, "manual binding must not enable automatic image generation");
                assert.deepEqual(service.get(productionOwner).draft.director.source.shots.slice(2), beforeShots.slice(2));
                assert.deepEqual(row(left).referenceBindings.filter(binding => oldBindingKeys.includes(binding.id)), beforeOrdinary, "ordinary references are untouched");
                assert.deepEqual(row(left).h3CharacterGroups, oldHero);
                assert.deepEqual(row(right), beforeOther);
                const trackResponse = await fetch(base + "/canvas/projects/" + canvasId + "/storyboard-track?nodeId=" + left.nodeId);
                assert.equal(trackResponse.status, 200);
                const derived = (await trackResponse.json()).tracks[left.segmentId] || { storyboardShots: savedTrack(), referenceBindings: row(left).referenceBindings };
                assert.deepEqual(derived.storyboardShots, savedTrack());
                const compiled = compileReferenceSubmission(project(), { ...row(left), ...derived });
                const submitted = compiled.references;
                const cueCount = Object.values(expected).filter(Boolean).length;
                for (const text of [row(left).prompt, compiled.compiledPrompt]) {
                    assert.equal([...text.matchAll(/Use <Picture \d+> as the composition reference for shot \d+\./g)].length, cueCount);
                }
                for (const [id, key] of Object.entries(expected)) {
                    if (!key) continue;
                    const slot = savedTrack().find(slot => slot.id === id);
                    const effective = submitted.find(ref => ref.id === slot.referenceBindingId);
                    assert.deepEqual([effective?.storageKey, effective?.role, effective?.usage], [key,"storyboard","reference"]);
                    const cue = "Use <Picture " + effective.ordinal + "> as the composition reference for shot " +
                        (savedTrack().findIndex(s => s.id === id) + 1) + ".";
                    assert.ok(row(left).prompt.includes(cue), row(left).prompt);
                    assert.ok(compiled.compiledPrompt.includes(cue), compiled.compiledPrompt);
                }
            };
            const pickShot = async (id, key, replace = false, noOp = false, expectedWrites = 1) => {
                await openShotTrack();
                const count = writes.length;
                if (replace) {
                    await shotCell(id).dblclick();
                    await page.getByRole("button", { name: "从画布替换" }).click();
                } else await shotCell(id).click();
                await page.getByRole("button", { name: /从画布选择参考/ }).waitFor();
                await pickNode(key);
                if (!noOp) await waitForWrite(count + expectedWrites, "production:clip-storyboard", left);
                else {
                    await page.waitForTimeout(350);
                    assert.equal(writes.length, count, "selecting the same archived image should be a no-op");
                }
                await openShotTrack();
            };
            interfereWithStoryboard = async () => {
                db.applyCanvasProjectOperations(canvasId, Number(project().revision), [{
                    type: "update_h3_segment", nodeId: left.nodeId, segmentId: left.segmentId, patch: { seed: 823411 },
                }, { type: "update_node", id: "alternate", patch: { position: { x: 554, y: 11 } } }], {
                    operationId: "concurrent-setting-and-node-move-" + theme, runtimeWrite: true, source: { kind: "system" },
                });
                if (theme === "light") return; // Canvas-only revision conflict.
                // In dark mode the owner revision ALSO changes. This adds a lower
                // shot's image, shifting the pending shot from Picture 1 to 2.
                const shotId = "s1", bindingId = "other-editor-panel", assetId = "storyboard:" + bindingId;
                const result = await fetch(base + productionPath + "/ops", { method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ operationId: "other-editor-bind-" + theme, expectedRevision: service.get(productionOwner).revision,
                        ops: [{ type: "replace_director_clip_storyboard", patch: true, segmentId: left.id,
                            canvasEdit: { projectId: canvasId, nodeId: left.nodeId, segmentId: left.segmentId, expectedCanvasRevision: project().revision },
                            shots: [{ id: shotId, keyframes: [{ id: "KF:s1:storyboard", assetId, anchor: "opening",
                                selection: { mode: "selected_result", resultId: "image:prop" }, subjectIds: [], retain: [], exclude: [], requiredForSubmission: true }] }],
                            shotInputs: { s1: { keyframePolicy: "reuse", keyframeAssetId: assetId, assetIds: [assetId] } },
                            keyframeBindings: [{ shotId, bindingId, assetId, storageKey: "image:prop" }] }],
                    }) });
                assert.equal(result.status, 200, JSON.stringify(await result.json()));
            };
            const beforeRetry = writes.length;
            await pickShot("s2", "alternate", false, false, 2);
            assert.deepEqual(writes.slice(beforeRetry).map(r => r.status), [409, 200]);
            assert.equal(row(left).seed, 823411, "rebased binding must not discard unrelated concurrent changes");

            assert.deepEqual(project().nodes.find(n => n.id === "alternate").position, { x: 554, y: 11 });
            assert.deepEqual(writes.at(-1).request.ops[0].shots.map(s => s.id), ["s2"], "retry is a one-Shot patch");
            await verifyTrack({ s1: theme === "light" ? undefined : "image:prop", s2: "image:alternate" });
            if (theme === "dark") {
                assert.ok(row(left).prompt.includes("Use <Picture 2> as the composition reference for shot 2."));
                assert.deepEqual(writes.slice(beforeRetry).map(r => r.body.code || "ok"), ["REVISION_CONFLICT", "ok"]);
            }
            await pickShot("s1", "alternate", theme === "dark");
            await verifyTrack({ s1: "image:alternate", s2: "image:alternate" });
            assert.notEqual(savedTrack()[0].referenceBindingId, savedTrack()[1].referenceBindingId);
            assert.notEqual(findShot("s1").keyframes[0].assetId, findShot("s2").keyframes[0].assetId);
            // "extra" is already used by the Clip's character group; assigning
            // it to one Shot must not turn that character into a storyboard.
            await pickShot("s2", "extra", true);
            await verifyTrack({ s1: "image:alternate", s2: "image:extra" });
            await pickShot("s2", "extra", true, true);
            await verifyTrack({ s1: "image:alternate", s2: "image:extra" });
            // Another editor removes the very image we are replacing. This is
            // a real committed production change, not a simulated 409 message.
            await openShotTrack();
            await shotCell("s2").dblclick();
            await page.getByRole("button", { name: "从画布替换" }).click();
            await page.getByRole("button", { name: /从画布选择参考/ }).waitFor();
            const beforeCollision = writes.length;
            interfereWithStoryboard = async () => {
                const prior = savedTrack().find(slot => slot.id === "s2").referenceBindingId;
                const result = await fetch(base + productionPath + "/ops", { method: "POST",
                    headers: { "Content-Type": "application/json" }, body: JSON.stringify({
                        operationId: "other-editor-unbind-" + theme, expectedRevision: service.get(productionOwner).revision,
                        ops: [{ type: "replace_director_clip_storyboard", patch: true, segmentId: left.id,
                            canvasEdit: { projectId: canvasId, nodeId: left.nodeId, segmentId: left.segmentId, expectedCanvasRevision: project().revision },
                            shots: [{ id: "s2", keyframes: [] }], shotInputs: { s2: { keyframePolicy: "none", assetIds: [] } },
                            removedStoryboardBindingIds: [prior] }],
                    }) });
                assert.equal(result.status, 200, JSON.stringify(await result.json()));
            };
            await pickNode("alternate");
            await page.getByText(/本段分镜已在别处修改|storyboard changed elsewhere/i).first().waitFor();
            assert.deepEqual(writes.slice(beforeCollision).map(r => r.status), [409], "no second POST overwrites the competing edit");
            await openShotTrack();
            await verifyTrack({ s1: "image:alternate", s2: undefined });
            errors.length = 0;
            await pickShot("s2", "extra");
            await verifyTrack({ s1: "image:alternate", s2: "image:extra" });
            for (const shotId of ["s2", "s1"]) {
                const count = writes.length;
                await shotCell(shotId).dblclick();
                await page.getByRole("button", { name: /删除分镜图.*保留分镜/ }).click();
                await waitForWrite(count + 1, "production:clip-storyboard", left);
                await openShotTrack();
                await verifyTrack({ s1: shotId === "s2" ? "image:alternate" : undefined, s2: undefined });
            }
            assert.equal(row(left).prompt, beforePrompt, "binding and detaching restores the original Picture map");
            assert.ok(stores.media.meta("image:alternate") && stores.media.meta("image:extra"));
            console.log("PASS", theme, mode, "actual timed Shot image bind / reload / same media / replace / no-op / detach; no generation");
            if (theme === "light") {
                // Both theme runs use the same database, but they are independent edits.
                // Clearing only the projected canvas does not undo the first run's authored overrides.
                await service.edit(productionOwner, {
                    operationId: "reset-reference-policy-between-themes", expectedRevision: service.get(productionOwner).revision,
                    ops: ["a", "b"].map(segmentId => ({ type: "set_segment_reference_policy", segmentId,
                        mode: "auto", additionsMode: "replace", additions: [] })),
                });
            }
        }, { browserHistory: !standalone, standalone, productionBackend: true, viewport: { width: 1900, height: 1100 },
            routeBackend: async (route, _, theme) => {
                if (!loaded.has(theme)) { loaded.add(theme); reset(); }
                const req = route.request(), url = new URL(req.url());
                const done = async (json, status = 200) => { await route.fulfill({ status, json }); return true; };
                const pathname = url.pathname;
                if (pathname === "/canvas/folders") return done({ ok: true, folders: [folder] });
                if (pathname === "/canvas/projects") return done({ ok: true, projects: [project()] });
                if (pathname === "/canvas/projects/" + canvasId) return done({ ok: true, project: project() });
                if (pathname.endsWith("/production-context")) return done({ ok: true, context: productionCanvasContext(db, canvasId) });
                if (pathname.endsWith("/changes")) return done({ ok: true, ...db.readCanvasChanges(canvasId, Number(url.searchParams.get("afterRevision"))) });
                if (pathname === "/drama/episodes/" + episodeId) return done({ ok: true, episode, canvas: project() });
                if (pathname === "/drama/projects/" + dramaId + "/episodes") return done({ ok: true, episodes: [episode] });
                if (pathname.startsWith("/media/")) {
                    const key = decodeURIComponent(pathname.split("/")[2]);
                    if (stores.media.meta(key)) { await route.fulfill({ contentType: "image/png", body: await stores.media.read(key) }); return true; }
                }
                if (pathname.startsWith(productionPath) || /^\/canvas\/projects\/[^/]+\/(?:ops|storyboard-track|text)$/.test(pathname)) {
                    if (pathname === productionPath + "/ops" && interfereWithStoryboard
                        && req.postDataJSON()?.ops?.[0]?.type === "replace_director_clip_storyboard") {
                        const edit = interfereWithStoryboard;
                        interfereWithStoryboard = undefined;
                        await edit();
                    }
                    const res = await fetch(base + pathname + url.search, { method: req.method(),
                        ...(req.method() === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: req.postData() }) });
                    const json = await res.json();
                    if (pathname === productionPath + "/ops") {
                        const write = { status: res.status, body: json, request: req.postDataJSON(), canvasRevision: Number(res.headers.get("x-fixture-canvas-revision")) };
                        if (advanceCanvasAfterOwnerResponse && res.ok && write.request.ops[0]?.type === "set_segment_reference_policy") {
                            const advance = advanceCanvasAfterOwnerResponse;
                            advanceCanvasAfterOwnerResponse = undefined;
                            advance();
                        }
                        writes.push(write);
                    }
                    return done(json, res.status);
                }
                return false;
            } });
    }
    const record = service.get(productionOwner);
    const draftBefore = structuredClone(record.draft);
    const projectBefore = structuredClone(project());
    const noticesBeforeFailure = [canvasNotices.length, sourceNotices.length];
    for (const type of ["set_segment_reference_policy", "replace_director_clip_storyboard"]) {
        const [{ referenceBaseline: _referenceBaseline, ...lastEdit }] = writes.findLast(write => write.request.ops[0].type === type).request.ops;
        const preconditions = [
            { id: "wrong-owner", expectedRevision: record.revision, address: { projectId: "wrong", expectedCanvasRevision: projectBefore.revision }, status: 400 },
            { id: "old-canvas", expectedRevision: record.revision, address: { expectedCanvasRevision: projectBefore.revision - 1 }, status: 409, code: "CLIP_CANVAS_REVISION_CHANGED" },
            { id: "old-source", expectedRevision: record.revision - 1, address: { expectedCanvasRevision: projectBefore.revision }, status: 409, code: "REVISION_CONFLICT" },
        ];
        for (const { id, expectedRevision, address, status, code } of preconditions) {
            const refused = await fetch(base + productionPath + "/ops", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
                expectedRevision, operationId: type + "-" + id, ops: [{ ...lastEdit, canvasEdit: { ...lastEdit.canvasEdit, ...address } }],
            }) });
            assert.equal(refused.status, status);
            if (code) assert.equal((await refused.json()).code, code);
            assert.deepEqual(service.get(productionOwner).draft, draftBefore);
            assert.deepEqual(project(), projectBefore, "A refused write leaves both Clips and prompts byte-for-byte unchanged");
            assert.deepEqual([canvasNotices.length, sourceNotices.length], noticesBeforeFailure, "rollback does not advertise a write");
        }
    }
} finally {
    await (api && new Promise(resolve => api.close(resolve)));
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
