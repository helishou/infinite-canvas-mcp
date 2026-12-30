// From repo root with the pinned Acheng runtime:
// CHROMIUM_PATH=/path/to/chromium node --import ./backend/node_modules/tsx/dist/loader.mjs web/tests/continuity-sqlite-check.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";
import { resolveAchengEngine } from "@basketikun/canvas-agent/skills/acheng";
import { directorModules } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../../backend/src/db.ts";
import { EpisodeProductionService } from "../../backend/src/drama/production.ts";
import { directorHash } from "../../backend/src/drama/director.ts";
import { startServer } from "../../backend/src/server.ts";
import { registerDramaProductionRoutes } from "../../backend/src/server/drama-production-routes.ts";

const { commit, patchVersion, runtimeId, version } = resolveAchengEngine();
const directory = mkdtempSync(join(tmpdir(), "studio-continuity-"));
const file = join(directory, "production.sqlite");
const db = new BackendDatabase(file);
const config = { url: "http://127.0.0.1", token: "continuity-test", port: 0, origins: [] };
const { app, events } = startServer(db, config);
const service = new EpisodeProductionService(db, events, directory);
const episode = { id: "ep", dramaId: "drama", episodeNumber: 1, title: "庭院", synopsis: "", fullPlot: "翠子抓住顺子的手臂。", canvasId: "canvas" };
const before = "尚未抓住顺子的手臂", after = "左手握住顺子的右上臂", released = "已松开顺子的手臂";
const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    character_registry: [{ id: "C_CUI", name: "翠子" }],
    scene_registry: [{ id: "SC02", name: "庭院" }],
    script_scenes: [{ id: "SC02", scene_id: "SC02", scene_name: "庭院", blocks: [{ id: "B01", kind: "action", text: episode.fullPlot }] }],
    subject_registry: [{ id: "SUB_CUI", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "C_CUI" }, pictureBindings: [] }],
    asset_plan: [], asset_cards: [], utterances: [],
    shots: ["翠子伸手抓住顺子", "院子空镜", "翠子再次出镜"].map((visual, i) => ({
        id: "SH0" + (i + 1), scene_id: "SC02", source_scene_id: "SC02", timeline_id: "T", story_order: i + 6, duration_frames: 96,
        subject_usages: i === 1 ? [] : [{ subjectId: "SUB_CUI", presentation: "visible", pictureBindingIds: [], referencePurpose: ["identity"], continuityFactIds: [], stateRequirements: [], localStartFrame: i === 0 ? 12 : 0, localEndFrame: i === 0 ? 60 : 96 }],
        camera: { framing: "MCU", attention_subject_ids: i === 1 ? [] : ["SUB_CUI"], editorial_reason: visual },
        visual, utterance_refs: [], reference_requirements: [], keyframes: [],
    })),
    segments: [{ id: "C1", shot_ids: ["SH01", "SH02", "SH03"], mode: "Ref2VA", mode_lock: "Ref2VA", mode_selection_reason: "使用角色参考" }],
    ledger: {
        contract_version: 2, timelines: [{ id: "T", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [],
        facts: [{ id: "F_GRIP", object_kind: "character", object_id: "C_CUI", display_name: "抓握状态",
            allowed_values: ["not_holding", "holding", "released"], value_descriptions: { not_holding: before, holding: after, released } }],
    },
};
let http, vite, browser, page;
try {
    db.upsertCanvasFolder({ id: "drama", name: "庭院", createdAt: new Date().toISOString(), isDrama: true });
    db.createCanvasProject({ id: "canvas", title: "庭院", nodes: [], connections: [] });
    db.upsertDramaEpisode(episode);
    const director = {
        schemaVersion: 1, engine: { commit, patchVersion, runtimeId, version }, source, sourceHash: directorHash(source),
        modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
        artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    };
    await service.edit(episode.id, { operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const emptyEpisode = { ...episode, id: "empty", title: "空账本", episodeNumber: 2, canvasId: "empty-canvas" };
    db.createCanvasProject({ id: emptyEpisode.canvasId, title: emptyEpisode.title, nodes: [], connections: [] });
    db.upsertDramaEpisode(emptyEpisode);
    const emptySource = { ...source, ledger: { ...source.ledger, facts: [] }, subject_registry: source.subject_registry.map(subject => ({
        ...subject, entityRef: { ...subject.entityRef, ownerId: emptyEpisode.id },
    })) };
    await service.edit(emptyEpisode.id, { operationId: "seed-empty", expectedRevision: 0, ops: [{ type: "set_director_production", director: {
        ...director, source: emptySource, sourceHash: directorHash(emptySource),
    } }] });
    console.log("Seeded production", service.get("ep").revision);
    registerDramaProductionRoutes(app, service, undefined, undefined, events);
    const canvas = new EpisodeProductionService(db, events, directory, true);
    registerDramaProductionRoutes(app, canvas, undefined, "/canvas/projects/:episodeId/production", events);
    http = app.listen(0, "127.0.0.1");
    await once(http, "listening");
    const backend = "http://127.0.0.1:" + http.address().port;
    process.env.CANVAS_TEST_BACKEND = backend;
    // Do not reuse the optimizer output from the studio-refresh.html fixture.
    vite = await createServer({ cacheDir: join(directory, "vite"), root: join(import.meta.dirname, ".."), server: { port: 0, host: "127.0.0.1", hmr: false, watch: null },
        optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["index.html"] } });
    await vite.listen();
    const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    config.origins.push(origin);
    const studioUrl = origin + "/drama-studio?dramaId=drama&episodeId=ep&workspace=continuity&target=shot:SH03";
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH, args: ["--disable-dev-shm-usage", "--disable-gpu", "--disable-software-rasterizer"] });
    const errors = [];
    const openEditor = async url => {
        const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
        await context.addInitScript(value => {
            if (location.protocol === "http:") sessionStorage.setItem("backend-connection", JSON.stringify(value));
        }, { url: backend, token: config.token });
        await context.route("**/*", route => [origin, backend].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
        const tab = await context.newPage();
        tab.on("pageerror", error => { errors.push(error.message); console.error(error); });
        tab.setDefaultTimeout(20000);
        await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 180000 });
        return tab;
    };
    const launcher = tab => tab.locator("[data-agent-launcher]");
    const anchors = async tab => {
        const queue = await tab.locator("[data-studio-queue-toggle]").boundingBox();
        const switcher = await tab.getByTestId("workspace-view-switcher").boundingBox();
        const { width, height } = tab.viewportSize();
        assert.ok(queue && width - queue.x - queue.width <= 16 && height - queue.y - queue.height <= 6);
        assert.ok(switcher && Math.abs(switcher.x + switcher.width / 2 - width / 2) <= 1);
        return { queue, switcher };
    };
    // Users reach the same ledger from the new Studio's primary navigation.
    const emptyPage = await openEditor(origin + "/drama-studio?dramaId=drama&episodeId=empty&workspace=continuity");
    const emptyGrid = emptyPage.locator("[data-continuity-timeline]");
    await emptyGrid.locator('[data-continuity-register="SUB_CUI:SH03"]').waitFor();
    await launcher(emptyPage).waitFor({state: "visible"});
    await emptyPage.waitForFunction(() => getComputedStyle(document.querySelector("[data-agent-launcher]")).bottom === "48px");
    const initialLauncher = await launcher(emptyPage).boundingBox();
    const firstAnchors = await anchors(emptyPage);
    await emptyGrid.locator('[data-continuity-register="SUB_CUI:SH03"]').click();
    await launcher(emptyPage).waitFor({state: "hidden"});
    assert.deepEqual(await anchors(emptyPage), firstAnchors);
    const observation = emptyGrid.locator("[data-continuity-observation]");
    // Cancel first to prove the original launcher returns without a layout jump.
    await emptyPage.getByRole("button", { name: "取消新增" }).click();
    await launcher(emptyPage).waitFor({state: "visible"});
    assert.deepEqual(await launcher(emptyPage).boundingBox(), initialLauncher);
    assert.deepEqual(await anchors(emptyPage), firstAnchors);
    await emptyGrid.locator('[data-continuity-register="SUB_CUI:SH03"]').click();
    await observation.getByRole("textbox", { name: "跟踪项" }).fill("衣装");
    await observation.getByRole("textbox", { name: "本镜确认的状态" }).fill("素白");
    await emptyPage.getByRole("button", { name: "确认这次变化" }).click();
    assert.deepEqual(service.get("empty").draft.director.source.ledger.facts, []);
    await launcher(emptyPage).waitFor({state: "hidden"});
    await emptyPage.locator("[data-continuity-save-action]").click();
    await emptyPage.getByText("已保存账本", { exact: true }).waitFor();
    await launcher(emptyPage).waitFor({state: "visible"});
    assert.deepEqual(await launcher(emptyPage).boundingBox(), initialLauncher);
    assert.deepEqual(await anchors(emptyPage), firstAnchors);
    const emptySaved = service.get("empty").draft.director.source.ledger;
    assert.equal(emptySaved.facts[0].object_id, "C_CUI");
    assert.equal(emptySaved.initial[0].value, "unknown");
    assert.deepEqual(emptySaved.events.map(row => [row.shot_id, row.before, row.after]), [["SH03", "unknown", "素白"]]);
    await emptyPage.reload();
    await emptyGrid.locator(`[data-continuity-track="${emptySaved.facts[0].id}:SH01"]`).getByText("尚未确认").waitFor();
    if (process.env.CONTINUITY_PROOF_DIR) await emptyPage.screenshot({ path: join(process.env.CONTINUITY_PROOF_DIR, "studio-continuity-first-observation.png"), animations: "disabled" });
    await emptyPage.context().close();

    const entryPage = await openEditor(origin + "/drama-studio?dramaId=drama&episodeId=ep");
    const tabs = entryPage.locator("[data-studio-episode-header] [data-studio-workspace]");
    const entry = tabs.filter({ hasText: "连续性账本" });
    await entry.waitFor();
    assert.deepEqual(await tabs.allTextContents(), ["剧本", "连续性账本", "分镜", "审片与交付"]);
    await entry.click();
    await entryPage.locator('[data-studio-continuity] [data-continuity-shot-id="SH01"]').waitFor();
    assert.equal(await entry.getAttribute("aria-pressed"), "true");
    assert.equal(await entryPage.locator("[data-studio-continuity] [data-production-inspector], [data-studio-continuity] [data-production-progress]").count(), 0);
    assert.equal(await entryPage.getByRole("combobox", { name: "故事时间线", exact: true }).count(), 0);
    assert.equal(await entryPage.getByRole("combobox", { name: "场次", exact: true }).count(), 0);
    assert.equal(new URL(entryPage.url()).searchParams.get("workspace"), "continuity");
    await entryPage.reload();
    await entryPage.locator('[data-studio-continuity] [data-continuity-shot-id="SH01"]').waitFor();
    await tabs.filter({ hasText: "分镜" }).click();
    await entryPage.locator("[data-studio-segment-shots] button").last().dblclick();
    await entryPage.locator('[data-studio-shot-id="SH03"] [data-studio-shot-more]').click();
    await entryPage.getByRole("menuitem", {name:"本镜连续性"}).click();
    await entryPage.locator('[data-continuity-shot-id="SH03"].is-selected').waitFor();
    assert.equal(new URL(entryPage.url()).searchParams.get("target"), "shot:SH03");
    assert.match(await entryPage.locator('[data-continuity-shot-id="SH01"]').innerText(), /镜头 1/);
    assert.match(await entryPage.locator('[data-continuity-shot-id="SH03"]').innerText(), /镜头 3/);
    assert.equal(await entryPage.locator("[data-continuity-view-selector]").count(), 0);
    await entryPage.getByRole("button", { name: "只看变化" }).click();
    await entryPage.locator("[data-continuity-shot-empty]").getByRole("button", { name: "清除筛选" }).click();
    await entryPage.locator('[data-continuity-shot-id="SH03"]').waitFor();
    await entryPage.locator("[data-continuity-open-issues]").click();
    await entryPage.locator('[data-continuity-studio-view="issues"]').waitFor();
    await entryPage.locator("[data-continuity-timeline-entry]").click();
    await entryPage.locator("[data-continuity-open-records]").click();
    const details = entryPage.locator(".continuity-extra-views");
    assert.equal(await details.getAttribute("open"), null);
    await details.locator("summary").click();
    await details.getByRole("button", { name: "起止对照" }).click();
    await entryPage.locator('[data-continuity-studio-view="timeline"]').waitFor();
    await entryPage.locator("[data-continuity-timeline-entry]").click();
    await entryPage.locator('[data-continuity-shot-id="SH03"].is-selected').waitFor();

    // A single tracked subject is editable immediately, even with no logged events.
    await entryPage.locator('[data-continuity-add="F_GRIP:SH01"]').waitFor();
    await entryPage.locator('[data-continuity-add="F_GRIP:SH03"]').waitFor();
    assert.equal(await entryPage.locator('[data-continuity-add="F_GRIP:SH02"]').count(), 0);
    if (process.env.CONTINUITY_PROOF_DIR) await entryPage.screenshot({ path: join(process.env.CONTINUITY_PROOF_DIR, "new-studio-continuity.png"), animations: "disabled" });
    for (const width of [320, 390]) {
        await entryPage.setViewportSize({ width, height: 844 });
        await launcher(entryPage).waitFor({state: "visible"});
        const initial = await launcher(entryPage).boundingBox();
        const fixed = await anchors(entryPage);
        await entryPage.locator('[data-continuity-track="F_GRIP:SH01"]').click();
        const drawer = entryPage.locator(".continuity-editor-drawer").getByRole("dialog");
        await drawer.waitFor();
        await launcher(entryPage).waitFor({state: "hidden"});
        await drawer.locator("[data-continuity-add-here]").click();
        await drawer.getByRole("button", {name: "取消新增"}).click();
        await drawer.locator(".ant-drawer-close").click();
        await drawer.waitFor({state: "hidden"});
        await launcher(entryPage).waitFor({state: "visible"});
        assert.deepEqual(await launcher(entryPage).boundingBox(), initial);
        assert.deepEqual(await anchors(entryPage), fixed);
    }
    for (const tab of await tabs.all()) {
        const box = await tab.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 391, "tab must remain inside the mobile viewport");
    }
    await tabs.filter({ hasText: "剧本" }).click();
    await entryPage.locator("[data-studio-continuity]").waitFor({ state: "detached" });
    await entryPage.context().close();
    console.log("Studio continuity: direct tab, ledger data, reload, mobile navigation passed.");

    page = await openEditor(studioUrl);
    const grid = page.locator("[data-continuity-timeline]");
    const routeError = page.getByRole("heading", { level: 1, name: "页面渲染出错", exact: true });
    await grid.or(routeError).waitFor({ timeout: 45000 });
    if (await routeError.isVisible()) throw new Error(await routeError.locator("..").textContent());
    await page.locator('[data-studio-continuity] [data-continuity-shot-id="SH03"].is-selected').waitFor();
    const opsPath = "/drama/episodes/ep/production/ops";
    const otherPath = opsPath;
    const writes = [];
    page.on("request", request => {
        if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/production/ops")) writes.push(request.postDataJSON());
    });
    const select = async (tab, name, text) => {
        const picker = tab.locator('.continuity-live-inspector .ant-select:has([aria-label="' + name + '"])');
        await picker.waitFor();
        await picker.evaluate(async el => {
            const popover = el.closest(".ant-popover");
            if (popover) await Promise.all(popover.getAnimations().map(a => a.finished.catch(() => {})));
        });
        await picker.click();
        const list = await picker.getByRole("combobox").getAttribute("aria-controls");
        const dropdown = tab.locator(".ant-select-dropdown").filter({ has: tab.locator('[id="' + list + '"]') });
        await dropdown.locator(".ant-select-item-option").filter({ hasText: text }).click();
    };
    const inline = page.locator(".continuity-live-inspector");
    const save = page.locator("[data-continuity-save-action]");
    const inspectorSave = inline.locator("footer [data-continuity-save-action]");
    const label = grid.locator(".continuity-cell-change");
    const track = grid.locator('[data-continuity-track="F_GRIP:SH01"]');
    const visible = async tab => {
        const rows = tab.locator("[data-continuity-timeline]");
        await rows.waitFor({ timeout: 120000 });
        await rows.locator(".continuity-subject-toggle").first().waitFor();
        if (!await rows.locator('[data-continuity-track="F_GRIP:SH01"]').count()) await rows.locator(".continuity-subject-toggle").first().click();
        await rows.locator('[data-continuity-track="F_GRIP:SH01"]').waitFor();
        const absent = rows.locator('[data-continuity-empty="F_GRIP:SH02"]');
        assert.equal(await absent.innerText(), "");
        assert.equal(await absent.locator("button, .continuity-state-line").count(), 0);
    };
    const verify = async revision => {
        const httpRead = await fetch(backend + "/drama/episodes/ep/production", { headers: { authorization: "Bearer " + config.token } });
        assert.equal(httpRead.status, 200);
        const { production } = await httpRead.json();
        assert.equal(production.revision, revision);
        const fresh = new BackendDatabase(file);
        try {
            const reopened = new EpisodeProductionService(fresh, undefined, directory).get(episode.id);
            assert.equal(reopened.revision, revision);
            const saved = reopened.draft.director;
            assert.equal(saved.sourceHash, directorHash(saved.source));
            assert.deepEqual(saved.source.ledger, production.draft.director.source.ledger);
            return saved.source.ledger;
        } finally { fresh.close(); }
    };
    const write = async (revision, collections) => {
        const count = writes.length;
        await inspectorSave.waitFor();
        const [response] = await Promise.all([
            page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === opsPath),
            save.dblclick(),
        ]);
        const result = await response.json();
        assert.equal(response.status(), 200, result.error);
        assert.equal(result.production.revision, revision);
        await save.waitFor({ state: "detached" });
        assert.equal(writes.length, count + 1);
        assert.equal(writes[count].expectedRevision, revision - 1);
        assert.equal(writes[count].ops.length, 1);
        assert.equal(writes[count].ops[0].type, "edit_director_continuity");
        assert.deepEqual(writes[count].ops[0].changes.map(change => change.collection), collections);
        const data = await verify(revision);
        assert.deepEqual(data, result.production.draft.director.source.ledger);
        assert.deepEqual(service.operationReceipt(episode.id, writes[count].operationId).draft.director.source.ledger, data);
        return data;
    };
    const refresh = async state => {
        if (state === before) await page.reload({ waitUntil: "domcontentloaded", timeout: 150000 });
        await visible(page);
        assert.equal(await grid.locator('[data-continuity-track="F_GRIP:SH03"]').locator("strong").innerText(), state);
    };
    await visible(page);

    await grid.locator('[data-continuity-add="F_GRIP:SH01"]').click();
    const confirm = inline.getByRole("button", { name: "确认这次变化" });
    await select(page, "变化后", after);
    assert.equal(await confirm.isDisabled(), true);
    await select(page, "初始状态", before);
    assert.equal(await confirm.isEnabled(), true);
    await inline.getByRole("button", { name: "取消新增" }).click();
    assert.equal(await save.count(), 0);
    assert.deepEqual((await verify(1)).initial, []);
    await track.click();
    await inline.locator("[data-continuity-add-here]").click();
    await select(page, "初始状态", before);
    await select(page, "变化后", after);
    await confirm.click();
    await label.waitFor();
    assert.equal(writes.length, 0);
    const created = await write(2, ["initial", "events", "requirements", "coverage"]);
    assert.deepEqual(created.initial, [{ timeline_id: "T", fact_id: "F_GRIP", value: "not_holding" }]);
    assert.equal(created.events.length, 1);
    const [event] = created.events;
    assert.equal(event.shot_id, "SH01");
    assert.equal(event.local_frame, 12);
    assert.equal(await grid.locator("[data-continuity-frame-slider], .continuity-axis").count(), 0);
    assert.equal(event.before, "not_holding");
    assert.equal(event.after, "holding");
    assert.deepEqual(created.requirements[0].event_ids, [event.id]);
    assert.deepEqual(created.coverage[0].event_ids, [event.id]);
    assert.ok(created.coverage[0].source_digest);
    console.log("PASS: initial and first anchored change saved together");
    await refresh(after);
    const locator = grid.getByRole("button", { name: /定位变化/ });
    await locator.click();
    const search = page.getByRole("textbox", { name: "搜索镜头、主体、状态或原因" });
    await search.waitFor();
    assert.equal(await page.locator('[data-continuity-shot-id="SH01"]').isVisible(), true);
    await search.fill("找不到的变化");
    assert.equal(await page.locator("[data-continuity-index-event]").count(), 0);
    await search.fill("抓握状态");
    const result = page.locator(`[data-continuity-index-event="${event.id}"]`);
    await result.waitFor();
    await page.keyboard.press("Escape");
    await search.waitFor({ state: "hidden" });
    assert.equal(await locator.evaluate(node => document.activeElement === node), true);
    await locator.click();
    await result.click();
    await search.waitFor({ state: "hidden" });
    assert.equal(await label.evaluate(node => document.activeElement === node), true);
    assert.match(await page.locator('[data-continuity-shot-id="SH01"]').getAttribute("class"), /is-selected/);
    assert.equal(writes.length, 1);
    if (process.env.CONTINUITY_PROOF_DIR) await page.screenshot({ path: join(process.env.CONTINUITY_PROOF_DIR, "studio-continuity-located.png"), animations: "disabled" });
    await inline.getByRole("button", { name: "编辑此事件" }).click();
    await select(page, "变化后", released);
    const corrected = await write(3, ["events"]);
    await launcher(page).waitFor({state: "visible"});
    assert.deepEqual(corrected.events, [{ ...event, after: "released", local_frame: event.local_frame }]);
    assert.deepEqual(corrected.coverage, created.coverage);
    console.log("PASS: correction preserves coverage");
    await refresh(released);
    const remove = async () => {
        await label.click();
        await inline.locator("[data-continuity-event-actions]").click();
        await page.locator(".ant-popover:visible").getByRole("button", { name: /^删\s*除$/ }).click();
        const modal = page.locator(".ant-modal-confirm");
        await modal.getByRole("button", { name: /删\s*除/ }).click();
        await modal.waitFor({ state: "hidden" });
        assert.equal(await label.count(), 0);
    };
    await remove();
    await page.getByRole("button", { name: "撤销最近一次删除" }).click();
    await label.waitFor();
    assert.equal(await save.count(), 0);
    await remove();
    const deleted = await write(4, ["events", "requirements", "coverage"]);
    assert.deepEqual(deleted.initial, created.initial);
    for (const key of ["events", "requirements", "coverage"]) assert.deepEqual(deleted[key], []);
    await refresh(before);
    assert.equal(await label.count(), 0);
    assert.equal(writes.length, 3);
    console.log("PASS: deletion and undo, no duplicate writes");
    // Two independent editors have read r4. Delay only the second request in
    // transit; both run through real authenticated HTTP handlers without mocks.
    const other = await openEditor(studioUrl);
    await visible(other);
    const draft = async (tab, state) => {
        const cell = tab.locator('[data-continuity-track="F_GRIP:SH01"]');
        await cell.click();
        await tab.locator("[data-continuity-add-here]").click();
        await select(tab, "变化后", state);
        await tab.getByRole("button", { name: "确认这次变化" }).click();
    };
    await draft(page, after);
    await draft(other, released);
    const inFlight = Promise.withResolvers();
    let delayedPost = false;
    await other.route(url => url.pathname === otherPath, route => {
        // A cross-origin CORS preflight may arrive before the actual write.
        if (route.request().method() !== "POST" || delayedPost) return route.fallback();
        delayedPost = true;
        inFlight.resolve(route);
    });
    const stalled = other.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === otherPath);
    await other.locator("[data-continuity-save-action]").click();
    const otherCommand = (await stalled).postDataJSON();
    assert.equal(otherCommand.expectedRevision, 4);
    const committed = await write(5, ["events", "requirements", "coverage"]);
    const conflict = other.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === otherPath);
    await (await inFlight.promise).continue();
    const response = await conflict;
    const body = await response.json();
    assert.equal(response.status(), 409, body.error);
    assert.equal(body.code, "REVISION_CONFLICT");
    assert.equal(body.current.revision, 5);
    const recovery = other.locator("[data-production-recovery-notice]");
    await recovery.waitFor();
    await recovery.getByText("查看保留草稿", { exact: true }).click();
    assert.deepEqual(JSON.parse(await recovery.locator("details").first().locator("pre").innerText()).events.map(row => row.after), ["released"]);
    await recovery.getByText("查看当前源稿并核对差异", { exact: true }).click();
    assert.deepEqual(JSON.parse(await recovery.locator("details").last().locator("pre").innerText()).events.map(row => row.after), ["holding"]);
    await recovery.getByRole("button", { name: "放弃本地修改，使用当前源稿" }).click();
    await recovery.waitFor({ state: "hidden" });
    await visible(other);
    assert.equal(await other.locator('[data-continuity-track="F_GRIP:SH03"] strong').innerText(), after);
    assert.equal(await other.locator("[data-continuity-save-action]").count(), 0);
    assert.deepEqual(await verify(5), committed);
    assert.equal(service.operationReceipt(episode.id, otherCommand.operationId), undefined);
    assert.equal(committed.events.length, 1);
    assert.equal(committed.events[0].local_frame, 12);
    const collision = otherCommand.ops[0].changes.find(c => c.collection === "events");
    assert.equal(collision.value.local_frame, committed.events[0].local_frame);
    assert.notEqual(collision.id, committed.events[0].id);
    const duplicate = await fetch(backend + opsPath, {
        method: "POST", headers: { authorization: "Bearer " + config.token, "content-type": "application/json" },
        body: JSON.stringify({ ...otherCommand, operationId: "same-frame", expectedRevision: 5, ops: [{ type: "edit_director_continuity", changes: [collision] }] }),
    });
    assert.equal(duplicate.status, 400);
    assert.equal((await duplicate.json()).code, "EVENT_ANCHOR_OCCUPIED");
    assert.deepEqual(await verify(5), committed);
    console.log("PASS: two editors on the same shot, 409 with recovery, duplicate anchored write rejected");
    assert.deepEqual(errors, []);
} catch (error) {
    if (page) console.log("UI:", (await page.locator("body").innerText().catch(() => "")).slice(0,1600));
    throw error;
} finally {
    await browser?.close();
    await vite?.close();
    http?.close();
    http?.closeAllConnections();
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
