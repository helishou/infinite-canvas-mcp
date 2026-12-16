import assert from "node:assert/strict";

// From web/: CHROMIUM_PATH=/usr/bin/chromium node tests/studio-refresh.mjs --segment-models
export async function checkStudioClipModels(page, origin, theme) {
    page.setDefaultTimeout(12000);
    const writes = [], modelWrites = [], models = {};
    const ids = ["formal-draft", "formal-bound", "formal-conflict"];
    const source = {
        shots: ids.map(id => ({ id: "shot-" + id, duration_frames: 48, visual: "镜头 " + id })),
        segments: ids.map((id, i) => ({ id, shot_ids: ["shot-" + id], title: "片段 " + (i + 1) })),
    };
    const clips = [{ id: "physical-bound", productionClipProjection: { targetId: "formal-bound" }, duration: 2 }];
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const payload = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [{ id: "demo", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/demo/episodes") payload.episodes = [{ id: "ep0", canvasId: "canvas0", episodeNumber: 1, title: "Episode 1", fullPlot: "A scene" }];
        if (url.pathname === "/drama/episodes/ep0") payload.canvas = { nodes: [{ id: "test-h3", type: "minimax-h3:video", metadata: { segments: clips } }] };
        if (url.pathname === "/drama/episodes/ep0/production") payload.production = { episodeId: "ep0", revision: 1, draft: { director: { source } } };
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !url.pathname.startsWith("/canvas/draft-sessions/")) writes.push(url.pathname);
        if (url.pathname === "/drama/episodes/ep0/production/segment-video-models") {
            if (request.method() === "GET") Object.assign(payload, { models, explicit: models });
            else {
                const input = request.postDataJSON(), applied = [], failures = [];
                modelWrites.push(input);
                for (const id of input.segmentIds) {
                    if (id === "formal-conflict") { failures.push({ segmentId: id, reason: "归属不明" }); continue; }
                    if (input.model) models[id] = input.model; else delete models[id];
                    applied.push({ segmentId: id, binding: id === "formal-draft" ? "draft" : "canvas" });
                }
                Object.assign(payload, { applied, failures, mediaSubmitted: false });
            }
        }
        return route.fulfill({ json: payload });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const pickers = page.locator("[data-studio-segment-video-model]");
    await pickers.first().waitFor();
    await pickers.first().click();
    const selectRegisteredModel = () => page.getByRole("menuitem").filter({ hasText: "grok-imagine-video" }).click();
    await selectRegisteredModel();
    await page.getByText(/首次同步到画布时应用/).waitFor();
    assert.deepEqual(modelWrites[0].segmentIds, ["formal-draft"]);
    await page.getByRole("checkbox", { name: "选择第 1 段" }).check();
    await page.getByRole("checkbox", { name: "选择第 2 段" }).check();
    await page.getByRole("checkbox", { name: "选择第 3 段" }).check();
    await page.locator("[data-studio-segment-batch-model]").click();
    await page.getByRole("menuitem", { name: "跟随默认模型" }).click();
    await page.getByText(/1 段未保存.*归属不明/).waitFor();
    assert.deepEqual(modelWrites[1].segmentIds.sort(), ids.slice().sort());
    assert.equal(modelWrites[1].model, null);
    assert.deepEqual(writes, Array(2).fill("/drama/episodes/ep0/production/segment-video-models"));
    console.log("Chromium: unbound Clip was saved directly; bulk reset used only formal IDs, reports the partial refusal, and creates no other writes.");
}
