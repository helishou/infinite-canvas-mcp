import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Real Studio buttons with synthetic read and submit responses. No execution.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const ep = { id: "ep4", canvasId: "canvas4", dramaId: "demo", episodeNumber: 4, title: "第4集", fullPlot: "丹房" };
const targets = [{ nodeId: "h3-a", segmentId: "canvas-clip-a" }, { nodeId: "h3-b", segmentId: "canvas-clip-b" }];
const source = {
    version: 2, fps_num: 24, fps_den: 1,
    segments: [{ id: "story-a", title: "独立段", shot_ids: ["s1"] }, { id: "story-b", title: "坏参考", shot_ids: ["s2"] }],
    shots: [{ id: "s1", duration_frames: 144, visual: "见山" }, { id: "s2", duration_frames: 144, visual: "入殿" }],
};
const nodes = targets.map((target, i) => ({
    id: target.nodeId, type: "minimax-h3:video",
    metadata: { segments: [{ id: target.segmentId, productionClipProjection: { targetId: source.segments[i].id },
        prompt: i ? "看 <Picture 4>" : "见山", duration: 6, referenceBindings: [] }] },
}));
const key = ({ nodeId, segmentId }) => JSON.stringify([nodeId, segmentId]);
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const preflights = [], submits = [], errors = [];
    let predecessorRequired = false;
    let unsupportedScope = false;
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const json = { ok: true, assets: [], episodes: [], tasks: [], projects: [], logs: [], versions: [], clipVideos: [],
            folders: [{ id: "demo", name: "Studio Demo", isDrama: true }], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = [ep];
        if (url.pathname === "/drama/episodes/ep4/production") json.production = { episodeId: ep.id, revision: 1, draft: { director: { source } } };
        if (url.pathname === "/drama/episodes/ep4") Object.assign(json, { episode: ep, canvas: { id: ep.canvasId, nodes } });
        if (url.pathname === "/canvas/projects/canvas4") json.project = { id: ep.canvasId, nodes, revision: 1 };
        if (url.pathname === "/drama/episodes/ep4/prerun") {
            const payload = request.postDataJSON();
            preflights.push(payload);
            const selected = payload.targets && !unsupportedScope ? new Set(payload.targets.map(key)) : null;
            const items = targets.map((target, i) => ({ ...target, index: i, targetId: source.segments[i].id,
                title: source.segments[i].title, status: (i || predecessorRequired) ? "error" : "ok",
                issues: i ? ["提示词里的 <Picture 4> 没有对应的参考连线"]
                    : predecessorRequired ? ["本段启用了尾帧续接，依赖上一段「门外」的已归档视频"] : [],
            })).filter(item => !selected || selected.has(key(item)));
            const failed = items.filter(item => item.status === "error").length;
            Object.assign(json, { ok: failed === 0, total: items.length, warnings: 0, failed, items, notes: [], next: "" });
        }
        if (url.pathname === "/canvas/generation/batch") {
            submits.push(request.postDataJSON());
            Object.assign(json, { tasks: [{ taskId: "synthetic-task", plans: 1 }], failures: [] });
        }
        return route.fulfill({ json });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep4&workspace=shots");
    await page.locator("[data-studio-segment-board]").waitFor();
    const toggle = (i) => page.getByRole("checkbox", { name: "选择第 " + i + " 段", exact: true }).click();
    const generate = (n) => page.getByRole("button", { name: "生成视频 · " + n + " 段", exact: true }).click();
    await toggle(1);
    const firstRead = page.waitForResponse(response => new URL(response.url()).pathname === "/drama/episodes/ep4/prerun");
    await generate(1);
    await firstRead;
    assert.deepEqual(preflights[0].targets, [targets[0]], "preflight must carry the exact selected canvas Clip, never the whole episode");
    await page.getByText(/已提交 1 段视频生成/).first().waitFor();
    assert.deepEqual(submits.map(call => call.targets), [[targets[0]]]);

    await toggle(2);
    await generate(1);
    const report = page.locator("[data-studio-prerun-report]");
    await report.getByText(/<Picture 4>.*没有对应的参考连线/).first().waitFor();
    assert.deepEqual(preflights[1].targets, [targets[1]]);
    assert.match(await report.innerText(), /第 2 段/);
    assert.equal(submits.length, 1, "a selected broken target must still block generation");

    await toggle(1);
    const allRead = page.waitForResponse(response => new URL(response.url()).pathname === "/drama/episodes/ep4/prerun");
    await generate(2);
    await allRead;
    assert.deepEqual(preflights[2].targets, targets);
    await page.getByRole("button", { name: "生成视频 · 2 段", exact: true }).waitFor();
    assert.equal(submits.length, 1, "selecting the full episode still finds the invalid target");

    await toggle(2);
    predecessorRequired = true;
    await generate(1);
    await report.getByText(/依赖上一段/).first().waitFor();
    assert.equal(submits.length, 1);
    predecessorRequired = false;
    unsupportedScope = true;
    await generate(1);
    await page.getByText(/没有返回所选段的体检结果/).first().waitFor();
    assert.equal(submits.length, 1, "an older Backend must not silently submit using an unverified scope");
    assert.deepEqual(errors, []);
    console.log("PASS: exact selection, failed selected segment, all selected, continuity diagnostic, and scope verification");
} finally {
    await browser?.close();
    await server.close();
}
