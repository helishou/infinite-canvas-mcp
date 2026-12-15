import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Real router, Director and Studio. The only tool event is synthetic; every business request stays in this fixture.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { entries: ["index.html"], include: ["dayjs", "zustand/react/shallow"] },
});
const recent = { id: "recent-ep", dramaId: "recent", title: "最近更新的剧目", episodeNumber: 1, canvasId: null };
const episode = { id: "ep2", dramaId: "older", title: "指定剧目的第二集", episodeNumber: 2, canvasId: "canvas2" };
const folders = [recent, episode].map(({ dramaId: id }, index) => ({ id, name: id, isDrama: true, createdAt: "2026-01-01", updatedAt: "2026-01-0" + (2 - index) }));
const owner = { kind: "episode", id: episode.id };
const workId = "work:episode";
let presentation = { key: "shot", owner, workId, workspace: "shots", action: "author", targetKind: "shot", targetId: "shot:02", canvasId: episode.canvasId, status: "ready" };
const results = [], writes = [], errors = [];
let contextReads = 0, mismatchedContext = false;
let browser, page;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    page = await browser.newPage({ viewport: { width: 1400, height: 900 }, serviceWorkers: "block" });
    page.setDefaultTimeout(45000);
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.addInitScript(() => {
        sessionStorage.setItem("backend-connection", JSON.stringify({ url: "http://127.0.0.1:17370", token: "fixture" }));
        window.EventSource = class extends EventTarget {
            constructor(url) {
                super();
                if (url.includes("/agent/events")) window.fixtureDirector = this;
            }
            close() {}
        };
    });
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), { pathname } = url;
        if (request.resourceType() === "font") return route.abort();
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(pathname)) return route.continue();
        const json = {
            ok: true, token: "fixture", folders, projects: [], config: {}, models: [], skills: [], data: [], logs: [], jobs: [],
            assets: [], tasks: [], versions: [], batches: [], clipVideos: [], operations: [], profiles: [], markers: [], items: [],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60000 },
        };
        if (pathname === "/agent/canvas/result" && request.method() === "POST") results.push(request.postDataJSON());
        else if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !pathname.startsWith("/canvas/draft-sessions/")) writes.push(pathname);
        // Disable the unrelated periodic prompt-source cache refresh in this isolated profile.
        if (pathname === "/settings/data/prompt-sources") json.value = { sources: [], schedule: { intervalMinutes: 0 } };
        if (pathname === "/drama/projects/recent/episodes") json.episodes = [recent];
        if (pathname === "/drama/projects/older/episodes") json.episodes = [{ ...episode, id: "ep1", title: "第一集", episodeNumber: 1, canvasId: null }, episode];
        if (pathname === "/drama/episodes/ep2") Object.assign(json, { episode, canvas: episode.canvasId ? { id: episode.canvasId, nodes: [], connections: [] } : null });
        if (pathname === "/canvas/projects/canvas2/production-context") {
            contextReads++;
            json.context = { role: "episode", owner: mismatchedContext ? { ...owner, id: recent.id } : owner, canvasId: episode.canvasId, episodeId: episode.id, dramaId: episode.dramaId };
        }
        if (pathname === "/drama/episodes/ep2/production/readiness") json.readiness = { presentation, targets: [], modules: {}, unresolved: [] };
        if (pathname.endsWith("/production")) json.production = { episodeId: pathname.split("/")[3], revision: 1, draft: {
            director: { workflow: {}, assets: {}, source: { shots: [{ id: "shot:02", duration_frames: 72, visual: "分镜测试" }], segments: [{ id: "seg:02", title: "目标剧情段", shot_ids: ["shot:02"], duration_frames: 72, mode: "T2VA" }] } },
        } };
        await route.fulfill({ json });
    });

    await page.goto(origin + "/drama-studio?dramaId=recent&episodeId=recent-ep", { waitUntil: "domcontentloaded", timeout: 360000 });
    console.log("Opened Studio");
    const header = page.locator("[data-studio-episode-header] h2");
    await header.filter({ hasText: recent.title }).waitFor({ timeout: 480000 });
    await page.waitForFunction(() => Boolean(window.fixtureDirector));
    console.log("Ready for synthetic navigation");
    const navigate = async () => {
        const requestId = "studio:" + results.length;
        const response = page.waitForResponse(r => new URL(r.url()).pathname === "/agent/canvas/result");
        await page.evaluate(input => window.fixtureDirector.dispatchEvent(new MessageEvent("tool_call", { data: JSON.stringify(input) })), {
            requestId, name: "site_navigate", input: { production: { ...owner, workId, view: "studio" } },
        });
        await response;
        return results.find(item => item.requestId === requestId);
    };
    const advance = async change => {
        presentation = { ...presentation, ...change };
        const ready = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/production/readiness"));
        await page.evaluate(entityId => window.dispatchEvent(new CustomEvent("backend-event", { detail: { type: "drama-production.updated", entityId } })), episode.id);
        await ready;
    };
    const checkRoute = async () => {
        await page.waitForURL(url => url.pathname === "/drama-studio" && url.searchParams.get("dramaId") === episode.dramaId
            && url.searchParams.get("episodeId") === episode.id && url.searchParams.get("workspace") === presentation.workspace
            && url.searchParams.get("target") === presentation.targetKind + ":" + presentation.targetId);
        await header.filter({ hasText: episode.title }).waitFor();
        await page.locator("[data-agent-launcher][data-chat-open=false]").waitFor();
    };
    const first = await navigate();
    assert.equal(first?.result?.ok, true, JSON.stringify(first));
    assert.equal(new URL(first.result.navigated, origin).searchParams.get("dramaId"), episode.dramaId);
    await checkRoute();
    await page.locator('[data-studio-workspace="shots"][aria-pressed=true]').waitFor();
    await page.locator('[data-segment="seg:02"]').first().waitFor();
    console.log("PASS Director navigation into a different drama and its non-first episode");
    await advance({ key: "asset", workspace: "assets", targetKind: "asset", targetId: "asset:02" });
    await checkRoute();
    await page.locator('[data-studio-workspace="clips"]').click();
    await page.locator('[data-agent-launcher] button[aria-controls="canvas-director-dialog"]').click();
    const resume = page.getByRole("button", { name: "回到当前制作", exact: true });
    await resume.waitFor();
    await advance({ key: "continuity", workspace: "continuity", targetKind: "shot", targetId: "shot:02" });
    assert.equal(new URL(page.url()).searchParams.get("workspace"), "clips", "manual navigation must pause follow");
    await resume.click();
    await checkRoute();
    console.log("PASS Studio route follows workspace and target changes after manual pause and return");
    assert.equal(contextReads, 1, "follow changes reuse the verified episode owner");

    mismatchedContext = true;
    const before = page.url();
    assert.ok((await navigate())?.error, "a mismatched canvas binding must fail before changing location");
    assert.equal(page.url(), before);

    // An episode without a bound canvas can still be opened in Studio without creating one.
    presentation = { ...presentation, key: "story", workspace: "story", targetKind: "scene", targetId: "intro", canvasId: undefined };
    episode.canvasId = null;
    assert.ok((await navigate())?.result?.ok);
    await checkRoute();
    assert.equal(contextReads, 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    console.log("PASS mismatched context rejected and unbound episode opened; no generation or business writes");
} catch (error) {
    console.error({ url: page?.url(), results, writes, errors, text: (await page?.locator("body").innerText())?.slice(0, 600) });
    throw error;
} finally {
    await browser?.close();
    await server.close();
}
