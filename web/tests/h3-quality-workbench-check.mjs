// From web, with Playwright Chromium installed:
// CANVAS_CHROMIUM=/path/to/chromium node --import ../backend/node_modules/tsx/dist/loader.mjs tests/h3-quality-workbench-check.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import path from "node:path";
import { BackendDatabase } from "../../backend/src/db.ts";

const db = new BackendDatabase(":memory:");
const omni = "engine-local::全能视频模型V";
const fallback = "engine-local::H3 展开流";
const cloud = "engine-remote::Cloud";
const aKey = omni + "::全能视频模型V";
const bKey = cloud + "::Cloud";
function create(id) {
    const model = id === "fallback" ? fallback : omni;
    db.createCanvasProject({ id, title: id, connections: [], nodes: [{ id: "h3", type: "minimax-h3:video", width: id === "controls" ? 1250 : 2600, height: 1100, metadata: { segments: [
        { id: "a", prompt: "First", mode: "t2v", duration: 5, ...(id === "controls" ? { start: 0 } : { selectedVideoModel: model, selectedVideoModelEnabled: true }), aspectRatio: "16:9", megapixels: 0.4,
            ...(id === "fallback" ? {} : { selectedVideoModelFieldValues: { [aKey]: { width: 864, height: 480, seed: 7 } } }) },
        { id: "b", prompt: "Second", mode: "t2v", ...(id === "controls" ? { start: 5, duration: 9 } : { duration: 5 }), selectedVideoModel: id.startsWith("mixed") ? cloud : model, selectedVideoModelEnabled: true,
            h3ParameterPolicy: "defaults", h3ParameterOverrides: ["selectedVideoModel", "selectedVideoModelEnabled"],
            ...(id.startsWith("mixed") ? { selectedVideoModelFieldValues: { [bKey]: { w: 1280, h: 720 } } } : {}) },
    ] } }, ...(id === "controls" ? [{
        id: "peer", type: "minimax-h3:video", width: 1250, height: 1100,
        metadata: { segments: [{ id: "a", start: 0, prompt: "Other node", mode: "t2v", duration: 12 }] },
    }] : [])] });
    return db.getCanvasProject(id);
}
const server = process.env.CANVAS_TEST_URL ? undefined : await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { entries: ["tests/h3-quality-workbench.html"], include: ["lucide-react", "@noble/hashes/sha256", "@noble/hashes/utils"] },
});
let browser;
try {
    await server?.listen();
    const origin = process.env.CANVAS_TEST_URL || `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CANVAS_CHROMIUM || process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(20_000);
    const errors = [];
    const operations = [];
    let rejectNext = false;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://127.0.0.1:17370/**", route => route.fulfill({ status: 503, json: { ok: false } }));
    await page.route("**/synthetic-h3-quality/**", async route => {
        const [, id, suffix] = new URL(route.request().url()).pathname.match(/\/synthetic-h3-quality\/([^/]+)(\/ops)?$/);
        if (!suffix) return await route.fulfill({ json: db.getCanvasProject(id) ?? create(id) });
        const { revision, ops } = route.request().postDataJSON();
        if (rejectNext) { rejectNext = false; return await route.fulfill({ status: 409, json: { error: "Synthetic save failure" } }); }
        operations.push(...ops);
        const receipt = db.applyCanvasProjectOperations(id, revision, ops, { operationId: `quality-${operations.length}` });
        await route.fulfill({ json: { operations: receipt.operations, revision: receipt.revision } });
    });
    const go = id => page.goto(`${origin}/tests/h3-quality-workbench.html?case=${id}`);
    const button = n => page.getByRole("button", { name: `${n}p`, exact: true });
    const width = page.locator(".nfh3-video-precise summary");
    const clips = id => db.getCanvasProject(id).nodes[0].metadata.segments;
    const choose = async n => { await button(n).click(); await page.getByText("清晰度已保存", { exact: true }).waitFor(); };
    await go("standard");
    await button(480).waitFor();
    await page.locator(".nfh3-settings-scope-control button").nth(1).click();
    await choose(480); // Already active in A, but must save for B with no override.
    assert.equal(clips("standard")[1].selectedVideoModelFieldValues[aKey].height, 480);
    for (const n of [720, 900, 1080]) {
        await choose(n);
        assert.match(await width.textContent(), new RegExp(`×${n}`));
        assert.deepEqual(clips("standard").map(c => c.selectedVideoModelFieldValues[aKey].height), [n, n]);
    }
    assert.ok(operations.some(op => op.type === "update_h3_segment" && op.segmentId === "b"));
    await page.reload();
    await button(1080).waitFor();
    assert.equal(await button(1080).getAttribute("aria-pressed"), "true");
    await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/standard/ops") && response.ok()),
        page.locator(".minimax-video-add").click(),
    ]);
    assert.equal(clips("standard").at(-1).selectedVideoModel, omni);
    assert.equal(clips("standard").at(-1).selectedVideoModelFieldValues[aKey].height, 1080);

    await go("mixed");
    await page.locator(".nfh3-settings-scope-control button").nth(1).click();
    await choose(1080);
    assert.deepEqual(clips("mixed")[0].selectedVideoModelFieldValues, { [aKey]: { width: 1920, height: 1088, seed: 7, __canvasH3ExplicitSize: true } });
    assert.deepEqual(clips("mixed")[1].selectedVideoModelFieldValues, { [bKey]: { w: 1920, h: 1080, __canvasH3ExplicitSize: true } });

    await go("mixed-limited");
    await button(1080).waitFor();
    assert.equal(await button(1080).isEnabled(), true, "the current Clip can generate 1080p");
    await page.locator(".nfh3-settings-scope-control button").nth(1).click();
    await page.getByText(/灰色档位超出至少一个 Clip/).waitFor();
    assert.equal(await button(1080).isEnabled(), false, "a remote Clip limited to 1280px must not be stretched");
    assert.equal(clips("mixed-limited")[0].selectedVideoModelFieldValues[aKey].height, 480);
    assert.equal(clips("mixed-limited")[1].selectedVideoModelFieldValues[bKey].h, 720);

    await go("limited");
    await button(900).waitFor();
    assert.equal(await button(900).isEnabled(), false);
    await page.getByText("灰色档位超出当前模型限制。").waitFor();
    rejectNext = true;
    await button(720).click();
    await page.getByText(/清晰度未获保存确认/).waitFor();
    assert.equal(clips("limited")[0].selectedVideoModelFieldValues[aKey].height, 480);

    await go("fallback");
    await choose(900);
    assert.match(await width.textContent(), /1600×896/);
    const input = page.getByLabel("自定义清晰度");
    await input.fill("1080");
    await input.press("Enter");
    await page.waitForFunction(() => document.querySelector(".nfh3-video-precise summary")?.textContent.includes("1920×1088"));
    assert.match(await width.textContent(), /1920×1088/);

    // H3 nodes without saved model flags must still allow an explicit choice.
    await page.setViewportSize({ width: 720, height: 740 });
    await go("controls");
    const node = page.locator('[data-node-id="h3"]');
    const peer = page.locator('[data-node-id="peer"]');
    const seconds = node.getByLabel("自定义秒数");
    const model = node.locator(".nfh3-settings-model .ant-select");
    const globalScope = node.locator(".nfh3-settings-scope-control button").last();
    const saved = async action => Promise.all([
        page.waitForResponse(response => response.url().endsWith("/controls/ops") && response.ok()),
        action(),
    ]);
    await model.waitFor();
    const original = clips("controls");
    const other = db.getCanvasProject("controls").nodes[1];
    assert.equal(await node.locator(".minimax-video-model-label").textContent(), fallback);
    const opened = operations.length;
    await model.click();
    const option = page.locator(".ant-select-dropdown:visible").getByText(cloud, { exact: true });
    await option.waitFor();
    assert.ok(await option.evaluate(el => el.clientWidth >= el.scrollWidth), "readable popup labels when the canvas is scaled");
    assert.equal(operations.length, opened, "opening the model picker never saves a default");
    await saved(() => option.click());
    assert.deepEqual(operations.slice(opened), [
        { type: "update_node", id: "h3", patch: {}, metadata: { h3LastSelectedVideoModel: cloud } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "a", patch: {
            selectedVideoModel: cloud, selectedVideoModelEnabled: true,
            h3ParameterOverrides: ["selectedVideoModel", "selectedVideoModelEnabled"],
        } },
    ]);
    assert.equal(clips("controls")[0].selectedVideoModel, cloud);
    assert.equal(clips("controls")[0].selectedVideoModelEnabled, true);
    assert.deepEqual(clips("controls")[1], original[1]);
    assert.deepEqual(clips("controls")[0].selectedVideoModelFieldValues, original[0].selectedVideoModelFieldValues);
    await globalScope.click();
    const before = operations.length;
    const peerCurrent = peer.locator(".nfh3-settings-scope-control button").first();
    assert.equal(await peerCurrent.getAttribute("aria-pressed"), "true");
    await model.click();
    await option.waitFor();
    await peerCurrent.click();
    await option.waitFor({ state: "hidden" });
    assert.equal(await globalScope.getAttribute("aria-pressed"), "true");
    assert.equal(await peerCurrent.getAttribute("aria-pressed"), "true");
    assert.equal(operations.length, before, "closing the model picker and moving to another node must be read-only");
    await seconds.click();
    await seconds.press("Tab");
    await seconds.fill("8");
    await seconds.press("Escape");
    await seconds.press("Tab");
    assert.equal(await seconds.inputValue(), "5");
    assert.deepEqual(clips("controls").map(clip => clip.duration), [5, 9]);
    assert.equal(operations.length, before, "focus, tab and cancel must not edit any Clip");
    await saved(() => seconds.press("Enter")); // Explicitly apply the current 5s to both.
    assert.deepEqual(clips("controls").map(clip => clip.duration), [5, 5]);
    await seconds.fill("7.5");
    await saved(() => seconds.press("Tab"));
    assert.deepEqual(clips("controls").map(clip => clip.duration), [7.5, 7.5]);
    await saved(() => node.getByRole("button", { name: "10s", exact: true }).click());
    await page.reload();
    await seconds.waitFor();
    assert.equal(await seconds.inputValue(), "10");
    assert.equal(await peer.getByLabel("自定义秒数").inputValue(), "12");
    assert.deepEqual(db.getCanvasProject("controls").nodes[1], other, "even a matching Clip id in a second node stays untouched");
    assert.deepEqual(clips("controls").map(clip => [clip.duration, clip.prompt, clip.selectedVideoModel]), [[10, "First", cloud], [10, "Second", omni]]);
    assert.deepEqual(errors, []);
    console.log("PASS: H3 Workbench, real SQLite ops, model-scoped dimensions, new Clip and refresh");
} finally {
    await browser?.close();
    await server?.close();
    db.close();
}
