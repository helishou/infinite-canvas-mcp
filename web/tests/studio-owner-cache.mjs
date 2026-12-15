import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const ep = { id: "ep0", canvasId: "canvas0", dramaId: "demo", episodeNumber: 1, title: "第一集", fullPlot: "山风过桥" };
const prodPath = "/drama/episodes/ep0/production";
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1800, height: 920 } });
    await page.clock.install();
    const reads = [], writes = [], errors = [];
    let committed = 0;
    let holdNext = false;
    let holdWrite = false;
    const writeHeld = Promise.withResolvers();
    const releaseWrite = Promise.withResolvers();
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    page.on("pageerror", e => { errors.push(e.message); console.log(e.stack); });
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const request = route.request();
        const { origin: requestOrigin, pathname } = new URL(request.url());
        if (requestOrigin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(pathname)) {
            return route.continue();
        }
        const json = { ok: true, folders: [{ id: "demo", name: "制作测试", isDrama: true }, { id: "next", name: "另外一剧", isDrama: true }],
            assets: [], tasks: [], logs: [], versions: [], projects: [], clipVideos: [], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (pathname === "/drama/projects/demo/episodes") json.episodes = [ep];
        if (pathname === "/drama/projects/next/episodes") {
            reads.push({ path: pathname, committed });
            json.episodes = [];
        }
        if (pathname === "/drama/episodes/ep0") {
            reads.push({ path: pathname, committed });
            Object.assign(json, { episode: ep, canvas: { id: ep.canvasId, revision: committed + 1, nodes: [] } });
        }
        if (pathname === prodPath + "/clip-videos/current") reads.push({ path: pathname, committed });
        if (pathname === prodPath) {
            reads.push({ path: pathname, committed });
            const name = committed === 2 ? "切剧后写回（后端确认）" : committed ? "新稿（后端确认）" : "保存前角色";
            json.production = { episodeId: ep.id, revision: committed + 1, draft: { director: {
                source: { asset_plan: [{ id: "actor", kind: "character", asset_name: name }], character_registry: [{ id: "actor", name, description: "角色" }], shots: [], segments: [] },
                assets: committed ? {} : { actor: { status: "running" } },
            } } };
            if (holdNext) { holdNext = false; held.resolve(); await release.promise; }
        }
        if (pathname === prodPath + "/ops") {
            writes.push(pathname);
            if (holdWrite) { holdWrite = false; writeHeld.resolve(); await releaseWrite.promise; }
            committed++;
            json.production = { episodeId: ep.id, revision: committed + 1 };
        }
        await route.fulfill({ json }).catch(error => {
            // Fetch cancellation after a confirmed write is a valid resolution of the old request.
            if (!/interception|closed|not found/i.test(error.message)) throw error;
        });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0");
    await page.getByRole("button", { name: "项目资产", exact: true }).click();
    const cast = page.locator("[data-studio-cast]");
    try { await cast.getByText("保存前角色", { exact: true }).first().waitFor({ timeout: 10000 }); }
    catch (error) { console.log("body", (await page.locator("body").innerText()).slice(0, 700), reads); throw error; }
    await cast.locator("[data-studio-cast-card-busy]").waitFor();
    assert.equal(reads.filter(read => read.path === "/drama/episodes/ep0").length, 1,
        "Studio detail, project assets, and looks should observe the same episode canvas request");
    const input = cast.locator('[data-studio-cast-detail] input[aria-label="名称"]');
    await input.fill("改角色");
    holdNext = true;
    await page.clock.fastForward(4_001);
    await held.promise;
    try {
        const ack = page.waitForResponse(response => new URL(response.url()).pathname === prodPath + "/ops");
        await page.getByRole("button", { name: "保存设定", exact: true }).click();
        assert.equal((await ack).status(), 200);
        try { await cast.getByText("新稿（后端确认）", { exact: true }).first().waitFor({ timeout: 5500 }); }
        catch (error) { console.log("held write", { committed, writes, reads }); throw error; }
        assert.equal(reads.filter(read => read.path === prodPath && read.committed).length, 1,
            "a fresh GET must complete after the save, before the old response is unblocked");
        assert.equal(reads.filter(read => read.path.endsWith("/clip-videos/current") && read.committed).length, 1,
            "a save must refresh the episode's clip summary too");
    } finally {
        release.resolve();
    }
    await page.clock.fastForward(100);
    assert.equal(await cast.getByText("保存前角色", { exact: true }).count(), 0);
    assert.equal(await cast.getByText("新稿（后端确认）", { exact: true }).first().isVisible(), true);
    await input.fill("切剧中的编辑");
    holdWrite = true;
    await page.getByRole("button", { name: "保存设定", exact: true }).click();
    await writeHeld.promise;
    const nextRead = page.waitForResponse(response => new URL(response.url()).pathname === "/drama/projects/next/episodes");
    const switchDrama = page.getByLabel("切换剧目");
    await switchDrama.selectOption("next");
    await nextRead;
    const ackNext = page.waitForResponse(response => new URL(response.url()).pathname === prodPath + "/ops");
    releaseWrite.resolve();
    await ackNext;
    await page.getByText(/已保存「切剧中的编辑」/).first().waitFor();
    await page.clock.fastForward(120);
    assert.equal(reads.filter(read => read.path === "/drama/projects/next/episodes").length, 1,
        "a late write from the old project must not refetch the project now on screen");
    assert.equal(await page.getByText("新稿（后端确认）", { exact: true }).count(), 0);
    assert.equal(reads.filter(read => read.path === prodPath && read.committed === 2).length, 0,
        "the departed project is invalidated without waking inactive reads");
    await switchDrama.selectOption("demo");
    await cast.getByText("切剧后写回（后端确认）", { exact: true }).first().waitFor();
    assert.deepEqual(writes, [prodPath + "/ops", prodPath + "/ops"]);
    assert.deepEqual(errors, []);
    console.log("PASS: one shared canvas read, save beats held GET, and a late write only invalidates its original project");
} finally {
    await browser?.close();
    await server.close();
}
