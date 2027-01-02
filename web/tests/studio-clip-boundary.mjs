import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Full Studio / StrictMode, synthetic production endpoint. No generation services.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const ids = ["s1", "s2", "s3", "s4"];
const source = {
    version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, fps_num: 24, fps_den: 1,
    shots: ids.map(id => ({ id, duration_frames: 96, visual: "镜头 " + id })),
    segments: [{ id: "seg1", shot_ids: ids.slice(0, 2), styleTemplateId: null }, { id: "seg2", shot_ids: ids.slice(2) }],
};
let revision = 1, browser;
const writes = [], errors = [];
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1600, height: 940 }, hasTouch: true });
    page.setDefaultTimeout(15000);
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const payload = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [{ id: "drama", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/drama/episodes") payload.episodes = [{ id: "ep", canvasId: "canvas", episodeNumber: 1, title: "Episode 1", fullPlot: "A scene" }];
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !url.pathname.startsWith("/canvas/draft-sessions/")) writes.push(request.postDataJSON());
        if (url.pathname === "/drama/episodes/ep") payload.canvas = { nodes: [{
            id: "test-h3", type: "minimax-h3:video", metadata: { segments: source.segments.map((segment, index) => ({
                id: "row-" + index, productionClipProjection: { targetId: segment.id }, duration: segment.shot_ids.length * 4,
                results: [{ storageKey: "video:old-seg" + (index + 1) }], status: revision === 1 ? "success" : "idle",
                ...(revision === 1 ? { resultStorageKey: "video:old-seg" + (index + 1) } : { inputOutdated: true }),
            })) },
        }] };
        if (url.pathname === "/drama/episodes/ep/production/ops") {
            const { expectedRevision, ops } = request.postDataJSON();
            if (expectedRevision !== revision || ops.length !== 1 || ops[0].type !== "repartition_director_clips" ||
                ops[0].segments.some((s, i) => s.executionProfileSourceId !== source.segments[i].id)) {
                return route.fulfill({ status: 409, json: { error: "stale partition" } });
            }
            revision++;
            source.segments = ops[0].segments.map((segment, i) => ({ id: "seg-" + revision + "-" + i, shot_ids: segment.shot_ids }));
        }
        if (url.pathname.startsWith("/drama/episodes/ep/production")) payload.production = { episodeId: "ep", revision, draft: { director: { source } } };
        return route.fulfill({ json: payload });
    });
    const grip = page.locator("[data-clip-boundary-grip]");
    const guide = page.locator("[data-clip-boundary-guide]");
    const open = async () => {
        await page.goto(origin + "/tests/studio-refresh.html?dramaId=drama&episodeId=ep&theme=light");
        await page.locator('[data-studio-panel="script"]').waitFor();
        await page.getByRole("button", { name: "分镜", exact: true }).click();
        await page.locator("[data-studio-adjust-boundaries]").click();
        await grip.waitFor();
    };
    const verify = async count => {
        await page.waitForFunction(n => document.querySelector("[data-studio-clip]")?.querySelectorAll("[data-track-shot]").length === n &&
            document.querySelector("[data-studio-boundaries]")?.getAttribute("aria-busy") === "false", count);
        assert.deepEqual(await page.locator("[data-studio-clip]").evaluateAll(groups => groups.map(group =>
            [...group.querySelectorAll("[data-track-shot]")].map(shot => shot.dataset.trackShot))), [ids.slice(0, count), ids.slice(count)]);
    };
    const points = async count => {
        const box = await grip.boundingBox();
        const chip = await page.locator("[data-track-shot]").nth(count - 1).boundingBox();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, end: chip.x + chip.width };
    };
    await open();
    await verify(2);
    const { x, y, end } = await points(1);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(end, y, { steps: 5 });
    await guide.waitFor();
    assert.equal(await page.locator("[data-clip-moving]").getAttribute("data-track-shot"), "s2");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await guide.waitFor({ state: "detached" });
    assert.equal(writes.length, 0);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(end, y, { steps: 5 });
    await page.mouse.up();
    await verify(1);
    await open();
    await verify(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await grip.scrollIntoViewIfNeeded();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x == null ? [] : [{ x, y, id: 1 }] });
    const moveTouch = async () => {
        const { x, y, end } = await points(2);
        await touch("touchStart", x, y);
        await touch("touchMove", end, y);
        await guide.waitFor();
    };
    await moveTouch();
    await touch("touchCancel");
    await guide.waitFor({ state: "detached" });
    assert.equal(writes.length, 1);
    await moveTouch();
    await touch("touchEnd");
    await verify(2);
    await page.setViewportSize({ width: 1600, height: 940 });
    await grip.press("ArrowRight");
    await verify(3);
    await open();
    await verify(3);
    await grip.press("ArrowRight");
    assert.deepEqual(writes.map(({ ops }) => ops[0].segments.map(segment => segment.shot_ids.length)), [[1, 3], [2, 2], [3, 1]]);
    assert.equal(await page.locator('[data-studio-video="1"]').count(), 0);
    await page.locator("[data-studio-segment-cover]").first().click();
    await page.locator("[data-studio-history-toggle]").click();
    const history = page.locator('[data-studio-version="canvas:video:old-seg1"]');
    await history.getByText("设为当前").waitFor();
    await history.getByText("预览").click();
    const preview = page.locator("[data-studio-inline-history-preview] video");
    await preview.waitFor();
    assert.match(await preview.getAttribute("src"), /old-seg1/);
    assert.equal(writes.length, 3);
    assert.deepEqual(errors, []);
    console.log("Studio Clip boundary: mouse, touch cancel, touch, keyboard, revision refresh, reload, and nonempty sides passed.");
} finally {
    await browser?.close();
    await server.close();
}
