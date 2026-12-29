import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// From web/: node tests/studio-refresh.mjs. CHROMIUM_PATH may select an installed Chromium.
// Full Studio + StrictMode, synthetic HTTP only. Count actual GETs after sharedGet has coalesced them.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: [...(process.argv.includes("--final-entry") ? ["index.html"] : []), "tests/studio-refresh.html", "tests/studio-version-ownership.html"] },
});
const checkProfile = process.argv.includes("--profile");
const checkInbox = process.argv.includes("--inbox");
const checkVoice = process.argv.includes("--voice");
const checkSettings = process.argv.includes("--settings");
const checkScript = process.argv.includes("--script-perf");
const checkMedia = process.argv.includes("--media-perf");
const checkVersionOwnership = process.argv.includes("--version-ownership");
const checkCovers = process.argv.includes("--covers");
const checkFinalEntry = process.argv.includes("--final-entry");
const checkFinal = process.argv.includes("--final") || process.argv.includes("--final-covers") || checkFinalEntry;
const checkEpisodes = process.argv.includes("--episodes");
const checkScheduler = process.argv.includes("--scheduler-summary");
const checkBatchGeneration = process.argv.includes("--batch-generation");
const checkRepeatedRefs = process.argv.includes("--repeated-refs");
const checkClipEdits = process.argv.includes("--clip-edits");
const checkSegmentModels = process.argv.includes("--segment-models");
const layout = (checkEpisodes || process.argv.includes("--layout")) && await import("./studio-layout.mjs");
const theme = process.argv.includes("--dark") ? "dark" : "light";
const episodes = Array.from({ length: 24 }, (_, i) => ({
    id: "ep" + i, canvasId: "canvas" + i, episodeNumber: i + 1, title: layout ? layout.episodeTitle(i) : "Episode " + i, fullPlot: "A scene",
}));
const errors = [], writes = [], reads = [];
const production = id => "/drama/episodes/" + id + "/production";
const actor = id => "Actor-" + id;
let browser, fail, hold, busy, saved, savedVoice;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: checkEpisodes ? { width: 390, height: 844 } : { width: 2400, height: 960 }, hasTouch: !!layout || checkSettings, isMobile: checkEpisodes });
    page.on("pageerror", error => errors.push(error.message));
    if (!layout && !checkScript && !checkMedia && !checkFinal && !checkCovers && !checkVersionOwnership && !checkSettings && !checkVoice && !checkInbox && !checkProfile && !checkRepeatedRefs && !checkClipEdits && !checkSegmentModels && !checkBatchGeneration && !checkScheduler) await page.clock.install();
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        // The actual route also mounts the app shell; never reach an Agent/provider during this fixture.
        // Set the app's prompt-source refresh interval to off; unrelated scheduled cache writes are still unexpected.
        if (checkFinalEntry && request.method() === "GET" && url.pathname === "/settings/data/prompt-sources")
            return route.fulfill({ json: { ok: true, value: { sources: [], schedule: { intervalMinutes: 0, lastFetchedAt: "" } } } });
        if (checkFinalEntry && /^\/agent\//.test(url.pathname)) return route.fulfill({ json: { ok: true, data: [] } });
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        if (layout && request.resourceType() === "image") return route.fulfill({
            contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="225"><rect width="100%" height="100%" fill="#567782"/><circle cx="200" cy="110" r="55" fill="#dfe8ed"/></svg>',
        });
        const json = {
            ok: true, projects: [], assets: [], tasks: [], versions: [],
            folders: [{ id: "demo", name: layout ? layout.project : "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 },
        };
        const chapterId = /^\/drama\/episodes\/(ep\d+)\/chapters$/.exec(url.pathname)?.[1];
        if (checkEpisodes && chapterId) json.chapters = [1, 2].map(chapterIndex => ({
            chapterIndex, title: chapterIndex === 1 ? "深夜的院落" : "雪堂灯尽", id: chapterId + "-" + chapterIndex,
            body: chapterId + " 开头 " + chapterIndex + "\n" + "夜色渐深，走廊的灯火被风吹灭。\n".repeat(80) + "末尾 " + chapterIndex,
        }));
        if (layout && url.pathname.endsWith("/impact")) Object.assign(json, { episodes: 0, segments: 0, targets: [] });
        if (layout && url.pathname.endsWith("/production/versions")) json.versions = [2, 1].map(version => ({
            version, stage: "director", impact: { shots: ["S1"] }, createdAt: "2026-01-01",
        }));
        if (checkVoice && url.pathname === "/canvas/assets") json.assets = [
            { id: "library-audio", kind: "audio", title: "素材音频", tags: [], data: { storageKey: "audio:library-sample" } },
        ];
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = episodes;
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !url.pathname.startsWith("/canvas/draft-sessions/")) {
            writes.push(url.pathname);
            if (url.pathname === production("ep0") + "/ops") {
                const patch = request.postDataJSON().ops[0].patch;
                if (checkVoice) savedVoice = patch;
                else saved = patch.name + "-confirmed";
            }
        }
        const ep = /^\/drama\/episodes\/(ep\d+)(\/production)?$/.exec(url.pathname);
        if (ep) {
            reads.push(url.pathname);
            const id = ep[1], name = id === "ep0" && saved || actor(id);
            const source = layout ? layout.productionSource(id) : {
                asset_plan: [{ id, kind: "character", asset_name: name }],
                character_registry: [{ id, name, description: "Studio fixture", ...(checkVoice ? savedVoice : {}) }], shots: [], segments: [],
            };
            if (ep[2]) {
                if (id === fail) return route.fulfill({ status: 500, json: { error: "unavailable" } });
                if (id === hold?.id) await hold.promise;
                const assets = id === busy ? { [id]: { status: "running" } } : {};
                json.production = { episodeId: id, revision: saved ? 2 : 1, draft: { director: { source, assets } } };
            } else json.canvas = { nodes: layout ? layout.nodes(id) : [] };
        }
        return route.fulfill({ json });
    });
    if (checkScheduler) {
        const { checkSchedulerSummary } = await import("./studio-scheduler-summary.mjs");
        await checkSchedulerSummary(page, origin, theme);
        assert.deepEqual(errors, []);
    } else if (checkRepeatedRefs) {
        const { checkRepeatedReferences } = await import("./studio-repeated-refs.mjs");
        await checkRepeatedReferences(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkClipEdits) {
        const { checkStudioClipEdits } = await import("./studio-clip-edits.mjs");
        await checkStudioClipEdits(page, origin);
        assert.deepEqual(errors, []);
    } else if (checkVoice) {
        await checkVoiceLibrary(page, origin);
        assert.deepEqual(writes, [production("ep0") + "/ops", production("ep0") + "/ops"]);
        assert.deepEqual(errors, []);
    } else if (checkScript) {
        const { checkScriptEditing } = await import("./studio-script-perf.mjs");
        await checkScriptEditing(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkMedia) {
        const { checkStudioMedia } = await import("./studio-media-perf.mjs");
        await checkStudioMedia(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkProfile) {
        const { checkStudioProfile } = await import("./studio-profile.mjs");
        await checkStudioProfile(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkInbox) {
        const { checkStudioInbox } = await import("./studio-inbox.mjs");
        await checkStudioInbox(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkSettings) {
        const { checkStudioSettings } = await import("./studio-settings.mjs");
        await checkStudioSettings(page, origin, theme, episodes.slice(0, 2));
        assert.deepEqual(writes, [], "no unrelated mutations or generation");
        assert.deepEqual(errors, []);
    } else if (checkBatchGeneration) {
        const { checkStudioBatchGeneration } = await import("./studio-batch-generation.mjs");
        await checkStudioBatchGeneration(page, origin, theme);
        assert.deepEqual(errors, []);
    } else if (checkSegmentModels) {
        const { checkStudioClipModels } = await import("./studio-clip-models.mjs");
        await checkStudioClipModels(page, origin, theme);
        assert.deepEqual(errors, []);
    } else if (checkVersionOwnership) {
        const { checkStudioVersionOwnership } = await import("./studio-version-ownership.mjs");
        await checkStudioVersionOwnership(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkCovers) {
        const { checkStudioCovers } = await import("./studio-covers.mjs");
        await checkStudioCovers(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else if (checkFinal) {
        const { checkStudioFinal } = await import("./studio-final.mjs");
        if (process.argv.includes("--final-covers")) {
            const { checkFinalCovers } = await import("./studio-final-covers.mjs");
            await checkFinalCovers(page, origin, theme);
        } else await checkStudioFinal(page, origin, theme);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else await checkStudio(page, origin);
} finally {
    await browser?.close();
    await server.close();
}

async function checkStudio(page, origin) {
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.getByLabel("切换剧目").waitFor();
    const button = name => page.getByRole("button", { name, exact: true });
    if (!checkEpisodes) await page.getByText("项目资产", { exact: true }).first().press("Enter");
    const cast = page.locator("[data-studio-cast]");
    if (layout) {
        try {
            if (checkEpisodes) await layout.checkEpisodes(page, theme);
            else await layout.checkLayout(page, theme);
        } catch (error) {
            if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/failed.png" });
            console.error(errors, (await page.locator("body").innerText()).slice(0, 650));
            throw error;
        }
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
    } else await checkRefresh(page, cast, button);
}

async function checkRefresh(page, cast, button) {
    await cast.getByText(actor("ep0"), { exact: true }).first().waitFor();
    const audit = page.locator('[data-audit-root][aria-busy="false"] [data-audit-content]');
    const refresh = page.locator("[data-audit-refresh]");
    const switchTo = id => page.locator("[data-audit-episode]").nth(Number(id.slice(2))).click();
    const read = async (id, action) => {
        const response = page.waitForResponse(res => new URL(res.url()).pathname === production(id));
        await action();
        await response;
        await audit.getByText(actor(id), { exact: true }).waitFor();
    };
    await read("ep0", () => button("按集核查").click());
    reads.length = 0;
    const elapsed = [];
    for (let i = 0; i < 5; ++i) {
        const start = performance.now();
        await read("ep0", () => refresh.click());
        elapsed.push(Math.round(performance.now() - start));
    }
    console.log(JSON.stringify({ episodes: episodes.length, auditReads: reads.length, clickToReadyMs: elapsed }));
    assert.deepEqual(reads.splice(0), Array(5).fill(production("ep0")));
    // Every episode switch must show its own assets. Reloading or polling never reads unrelated canvases.
    let seed = 0x5a71, current = 0;
    for (let i = 0; i < 12; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        current = (current + 1 + seed % (episodes.length - 1)) % episodes.length;
        const id = episodes[current].id;
        await read(id, () => switchTo(id));
        assert.deepEqual(reads.splice(0), [production(id)]);
    }
    const selected = episodes[current].id;
    await read(selected, () => page.clock.fastForward(4_001));
    assert.deepEqual(reads.splice(0), [production(selected)]);
    fail = selected;
    await refresh.click();
    await audit.locator("[data-audit-notice]").waitFor();
    await audit.getByText(actor(selected), { exact: true }).waitFor();
    fail = undefined;
    await read(selected, () => button("重试").click());
    assert.equal(await audit.locator("[data-audit-notice]").count(), 0);

    hold = { id: "ep1", ...Promise.withResolvers() };
    const late = page.waitForResponse(r => new URL(r.url()).pathname === production(hold.id));
    await Promise.all([page.waitForRequest(r => new URL(r.url()).pathname === production(hold.id)), switchTo(hold.id)]);
    await read("ep2", () => switchTo("ep2"));
    hold.resolve();
    await late;
    await page.clock.fastForward(100);
    assert.equal(await audit.getByText(actor("ep2"), { exact: true }).count(), 1);
    assert.equal(await audit.getByText(actor("ep1"), { exact: true }).count(), 0);

    // Hidden views stop polling. While the library is visible, only the busy episode needs a final image + draft pair.
    await button("版本记录与对比").click();
    await page.getByText("本集还没有发布版本").waitFor();
    reads.length = 0;
    await page.clock.fastForward(4_001);
    assert.deepEqual(reads, []);
    busy = "ep3";
    await button("资产库").click();
    const generating = cast.locator("[data-studio-cast-card-busy]");
    await generating.waitFor();
    reads.length = 0;
    busy = undefined;
    await page.clock.fastForward(4_001);
    await generating.waitFor({ state: "hidden" });
    assert.deepEqual(reads.splice(0).sort(), ["/drama/episodes/ep3", production("ep3")]);
    await page.clock.fastForward(4_001);
    assert.deepEqual(reads, []);

    // Only a fresh response carries the suffix. A local draft or a stale cache cannot pass.
    const name = cast.locator('[data-studio-cast-detail] input[aria-label="名称"]');
    await name.fill("Updated");
    await button("保存设定").click();
    await cast.getByText("Updated-confirmed", { exact: true }).first().waitFor();
    assert.deepEqual(writes, [production("ep0") + "/ops"]);
    assert.equal(reads.filter(p => p === production("ep0")).length, 1);
    assert.deepEqual(errors, []);
    console.log("passed: seed 0x5a71, switch, late response, retry, view-specific polling and post-edit reload");
}


// Exercise the real role page, with synthetic audio and a pre-existing settings record.
async function checkVoiceLibrary(page, origin) {
    const key = "drama-studio:settings:demo";
    await page.addInitScript(key => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
            hook: "保留这个设置",
            voiceProfiles: [{ id: "vp-old", name: "已有音色一", description: "温和", sampleRef: "audio:old" }],
        }));
    }, key);
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    const nav = page.getByRole("navigation", { name: "制作台视图" });
    await nav.getByRole("button", { name: "设置", exact: true }).click();
    await page.locator("[data-studio-settings]").waitFor();
    assert.equal(await page.getByRole("button", { name: "添加音色", exact: true }).count(), 0);
    await nav.getByRole("button", { name: "项目资产", exact: true }).click();
    const picker = page.locator("[data-studio-cast-voice-select]");
    await picker.locator('option[value="voiceprofile:vp-old"]').waitFor({ state: "attached" });
    await picker.selectOption("voiceprofile:vp-old");
    await page.getByText(/已为.*绑定声音样本/).waitFor();
    assert.equal(savedVoice.voice.storageKey, "audio:old");
    assert.equal(savedVoice.voice_description, "温和");

    // The real app shell hydrates the shared audio store; the lightweight fixture calls the same store method.
    await page.evaluate(async () => {
        const { hydrateAssets } = await import("/src/stores/use-asset-store.ts");
        await hydrateAssets();
    });
    await picker.locator('option[value="library-audio"]').waitFor({ state: "attached" });
    await picker.selectOption("library-audio");
    await page.waitForFunction(() => document.querySelector("[data-studio-cast-voice-select]")?.value === "library-audio");
    assert.equal(savedVoice.voice.storageKey, "audio:library-sample");
    await page.getByRole("button", { name: "保存为音色", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "管理音色" });
    await modal.getByLabel("音色名称").fill("新音色");
    await modal.getByRole("button", { name: "保存音色", exact: true }).click();
    await modal.getByText("新音色", { exact: true }).waitFor();
    let record = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
    assert.equal(record.hook, "保留这个设置");
    assert.equal(record.voiceProfiles[1].sampleRef, "audio:library-sample");
    assert.equal(record.voiceProfiles[0].id, "vp-old");

    await modal.getByText("新音色", { exact: true }).locator("xpath=ancestor::li").getByRole("button", { name: "编辑" }).click();
    await modal.getByLabel("音色名称").fill("改名音色");
    await modal.getByRole("button", { name: "保存音色", exact: true }).click();
    await modal.getByText("改名音色", { exact: true }).waitFor();
    await page.reload();
    await nav.getByRole("button", { name: "项目资产", exact: true }).click();
    await picker.getByText("改名音色", { exact: true }).waitFor({ state: "attached" });
    await page.getByRole("button", { name: "管理音色", exact: true }).click();
    await modal.getByText("改名音色", { exact: true }).locator("xpath=ancestor::li").getByRole("button", { name: "移除" }).click();
    await page.locator(".ant-modal-confirm").filter({ hasText: "移除「改名音色」？" }).getByRole("button", { name: /移\s*除/ }).click();
    await modal.getByText("改名音色", { exact: true }).waitFor({ state: "hidden" });
    record = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
    assert.deepEqual(record.voiceProfiles.map(p => p.id), ["vp-old"]);
    assert.equal(savedVoice.voice.storageKey, "audio:library-sample");
    console.log(theme, "role voice: existing preset, library audio, save, edit, reload, remove without rebinding");
}
