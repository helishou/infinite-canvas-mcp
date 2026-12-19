import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const importedText = "内景·茶馆·白天\n小叶放下一只刻有字的铜铃。";
const ep = {
    id: "ep1", canvasId: "canvas1", dramaId: "demo", episodeNumber: 1, title: "第一集",
    synopsis: "  ", fullPlot: "", sourceFormat: "script", sourceText: importedText,
};
const production = { episodeId: ep.id, revision: 1, draft: {} };
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const submits = [], writes = [];
    let outcome = "failed";
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin === origin && req.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const json = { ok: true, assets: [], episodes: [], tasks: [], projects: [], logs: [], versions: [], clipVideos: [],
            folders: [{ id: "demo", name: "Studio Demo", isDrama: true }], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = [ep];
        if (url.pathname === "/drama/episodes/ep1/production") json.production = production;
        if (url.pathname === "/drama/episodes/ep1/production/ops") {
            const body = req.postDataJSON();
            writes.push(body);
            for (const op of body.ops) {
                if (op.type === "set_director_brief") production.draft.director = { source: { version: 2, asset_plan: [] } };
                if (op.type === "create_manual_director_asset") production.draft.director.source.asset_plan.push(op.assetPlan);
            }
            json.production = { ...production, revision: ++production.revision };
        }
        if (url.pathname === "/drama/episodes/ep1") Object.assign(json, { episode: ep, canvas: { id: ep.canvasId, nodes: [] } });
        if (url.pathname === "/canvas/projects/canvas1") json.project = { id: ep.canvasId, nodes: [], revision: 1 };
        if (url.pathname === "/canvas/generation") {
            submits.push(req.postDataJSON());
            json.taskId = "extract";
        }
        if (url.pathname === "/tasks/extract") {
            json.task = outcome === "failed"
                ? { status: "failed", error: "测试文本模型超时" }
                : { status: "succeeded", result: { texts: [{ content: JSON.stringify({
                    characters: outcome === "empty" ? [] : [{ name: "小叶", appearance: "黑发蓝衣" }],
                    props: [], scenes: [],
                }) }] } };
        }
        return route.fulfill({ json });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo");
    await page.getByRole("button", { name: "项目资产", exact: true }).click();
    const episode = page.getByLabel("提取设定的剧集");
    await page.waitForFunction(() => document.querySelector('[aria-label="提取设定的剧集"]')?.value === "ep1");
    assert.equal(await episode.inputValue(), "ep1");
    assert.equal(submits.length, 0, "import and opening assets must not silently submit a model job");
    const extract = page.getByRole("button", { name: "从剧本提取设定", exact: true });
    const status = page.locator("[data-studio-extract-status]");
    await extract.click();
    await status.getByText(/提取失败：测试文本模型超时/).waitFor();
    assert.equal(submits[0].mode, "text");
    assert.ok(submits[0].prompt.includes(importedText));
    assert.equal(writes.length, 0);
    outcome = "empty";
    await extract.click();
    await status.getByText(/本次提取没有新增设定/).waitFor();
    assert.equal(writes.length, 0);
    outcome = "success";
    await extract.click();
    await status.getByText(/已新增 1 项设定/).waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].ops.map(op => op.type), ["set_director_brief", "create_manual_director_asset"]);
    assert.equal(writes[0].ops[1].assetPlan.asset_name, "小叶");
    assert.ok(submits.every(job => job.mode === "text"), "asset extraction must not generate images");
    console.log("PASS Studio imported script extraction: exact input, auto-selection, failure vs empty, retry and asset write");
} finally {
    await browser?.close();
    await server.close();
}
