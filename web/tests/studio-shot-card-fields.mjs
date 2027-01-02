import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Open the real Studio Clip dialog with an isolated production fixture.
const shots = [
    { id: "S1", visual: "窗边的剪影", action: "侧身回望", camera: { framing: "MS", movement: "跟拍", description: "  窗边的剪影 " } },
    { id: "S2", imagePrompt: "空的站台", action: "举手示意", camera: { movement: "举手示意", description: "低机位缓推" } },
    { id: "S3", visual: "灯灭", action: "转身", camera: { framing: "CU", movement: "横移", description: "横移至门框" } },
    { id: "S4", visual: "旧站牌", movement: "拉远", camera: { description: " 拉远 " } },
    { id: "S5", visual: "站台", videoPrompt: "先走后停，镜头逐渐拉远" },
].map(shot => ({ ...shot, duration_frames: 24 }));
const source = { shots, segments: [{ id: "C1", shot_ids: shots.map(s => s.id) }] };
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."), server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
let browser, page;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && route.request().method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const payload = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [{ id: "drama", name: "Studio Demo", isDrama: true }] };
        if (url.pathname === "/drama/projects/drama/episodes") payload.episodes = [{ id: "ep", canvasId: "canvas", episodeNumber: 1, title: "月台", fullPlot: "候车" }];
        if (url.pathname.startsWith("/drama/episodes/ep/production")) payload.production = { episodeId: "ep", revision: 1, draft: { director: { source } } };
        return route.fulfill({ json: payload });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=drama&episodeId=ep");
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-segment-cover]").click();
    const fields = page.locator("[data-studio-shot-card-fields]");
    await fields.first().waitFor();
    const results = await fields.evaluateAll(cards => cards.map(card => [...card.children].map(row => [...row.children].map(cell => cell.textContent))));
    assert.equal(results.length, shots.length);
    const camera = ["中景 · 跟拍", "低机位缓推", "近景 · 横移 · 横移至门框", "拉远", "—"];
    for (const [i, rows] of results.entries()) {
        assert.deepEqual(rows.map(([label]) => label), ["景别", "场景", "画面", "动作", "对白"]);
        assert.deepEqual(rows.map(([, value]) => value), [camera[i], "—", shots[i].visual || shots[i].imagePrompt, shots[i].action || "—", "无"]);
    }
    assert.deepEqual(errors, []);
    console.log("Studio Clip detail: five shot cards keep one action row and only independent camera data.");
} catch (error) {
    if (page) console.error((await page.locator("body").innerText().catch(() => "")).slice(0, 900));
    throw error;
} finally {
    await browser?.close();
    await server.close();
}
