import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// From web/: node tests/studio-refresh.mjs. CHROMIUM_PATH may select an installed Chromium.
// Full Studio + StrictMode, synthetic HTTP only. Count actual GETs after sharedGet has coalesced them.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const episodes = Array.from({ length: 24 }, (_, i) => ({
    id: "ep" + i, canvasId: "canvas" + i, episodeNumber: i + 1, title: "Episode " + i, fullPlot: "A scene",
}));
const errors = [], writes = [], reads = [];
const production = id => "/drama/episodes/" + id + "/production";
const actor = id => "Actor-" + id;
let browser, fail, hold, busy, saved;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 2400, height: 960 } });
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.install();
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const json = {
            ok: true, projects: [], assets: [], tasks: [], versions: [],
            folders: [{ id: "demo", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 },
        };
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = episodes;
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !url.pathname.startsWith("/canvas/draft-sessions/")) {
            writes.push(url.pathname);
            if (url.pathname === production("ep0") + "/ops") saved = request.postDataJSON().ops[0].patch.name + "-confirmed";
        }
        const ep = /^\/drama\/episodes\/(ep\d+)(\/production)?$/.exec(url.pathname);
        if (ep) {
            reads.push(url.pathname);
            const id = ep[1], name = id === "ep0" && saved || actor(id);
            const source = {
                asset_plan: [{ id, kind: "character", asset_name: name }],
                character_registry: [{ id, name, description: "Studio fixture" }], shots: [], segments: [],
            };
            if (ep[2]) {
                if (id === fail) return route.fulfill({ status: 500, json: { error: "unavailable" } });
                if (id === hold?.id) await hold.promise;
                const assets = id === busy ? { [id]: { status: "running" } } : {};
                json.production = { episodeId: id, revision: saved ? 2 : 1, draft: { director: { source, assets } } };
            } else json.canvas = { nodes: [] };
        }
        return route.fulfill({ json });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0");
    await page.getByLabel("切换剧目").waitFor();
    const button = name => page.getByRole("button", { name, exact: true });
    await page.getByText("项目资产", { exact: true }).first().press("Enter");
    const cast = page.locator("[data-studio-cast]");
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
} finally {
    await browser?.close();
    await server.close();
}
