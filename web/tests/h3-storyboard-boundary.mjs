import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// Real H3 node on the Workbench canvas. Services are mocked; verify the host's
// optimistic project, not just the timeline's transient drag preview.
const project = {
    id: "overlay-test-main", title: "H3 分镜轨", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: 0.5 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines",
    nodes: [{
        id: "h3", title: "夜雨", type: "minimax-h3:video", position: { x: 120, y: 220 }, width: 2600, height: 1100,
        metadata: { segments: ["a", "b"].map((id, i) => ({
            id, duration: 6, start: 6 * i, mode: "ref2va", taskMode: "ref2va", prompt: id, result: "",
            selectedVideoModel: "engine-local::H3 展开流", selectedVideoModelEnabled: true,
            storyboardModeEnabled: true, storyboardShots: (i === 0 ? [0.25, 4.75, 1] : [2, 3, 1]).map((duration, index) => ({ id: id + index, duration })),
        })) },
    }],
};
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1, `boundary x: ${actual} vs ${expected}`);

await checkCanvasSurface(project, async ({ page, canvas, theme, writes }) => {
    const node = canvas.locator('[data-node-id="h3"]').first();
    await node.click({ position: { x: 35, y: 15 } });
    await canvas.locator("[data-canvas-node-toolbar]").waitFor();
    const lane = node.locator('.minimax-storyboard-lane[data-segment-id="b"]');
    const handle = lane.getByRole("separator", { name: "调整相邻分镜时长" }).first();
    await handle.waitFor();
    await page.evaluate(() => {
        window.pickRequests = 0;
        window.addEventListener("canvas-reference-pick-request", () => ++window.pickRequests);
    });
    const segments = () => page.evaluate(async () => {
        const { useCanvasStore } = await import("/src/stores/canvas/use-canvas-store.ts");
        return useCanvasStore.getState().projects.find(p => p.id === "overlay-test-main").nodes[0].metadata.segments;
    });
    const expected = await segments();
    // A click without movement must not normalize an existing short Shot to the minimum.
    await node.locator('.minimax-storyboard-lane[data-segment-id="a"] .minimax-storyboard-boundary').first().click();
    assert.deepEqual(await segments(), expected, "a click is not a timing edit");
    const start = await handle.boundingBox();
    const x = start.x + start.width / 2, y = start.y + start.height / 2;
    const second = (await lane.boundingBox()).width / 6;
    assert.ok(await handle.evaluate((el, [x, y]) => el === document.elementFromPoint(x, y), [x, y]));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + second, y, { steps: 5 });
    await frame(page);
    near((await handle.boundingBox()).x, start.x + second);
    assert.deepEqual(await segments(), expected, "preview must not commit");
    await page.mouse.up();
    await frame(page);
    expected[1].storyboardShots[0].duration = 3;
    expected[1].storyboardShots[1].duration = 2;
    assert.deepEqual(await segments(), expected, "only the dragged pair may change");
    near((await handle.boundingBox()).x, start.x + second);

    // Global parameter scope must not propagate storyboard timing to another Clip.
    const globalScope = node.locator(".nfh3-settings-scope-control button").last();
    await globalScope.click();
    assert.equal(await globalScope.getAttribute("aria-pressed"), "true");
    const session = await page.context().newCDPSession(page);
    const touch = (type, clientX) => session.send("Input.dispatchTouchEvent", {
        type, touchPoints: clientX == null ? [] : [{ id: 0, x: clientX, y }],
    });
    await touch("touchStart", x + second);
    await touch("touchMove", x - second);
    await frame(page);
    near((await handle.boundingBox()).x, start.x - second);
    await touch("touchCancel");
    await frame(page);
    near((await handle.boundingBox()).x, start.x + second);
    assert.deepEqual(await segments(), expected, "cancel must discard the preview");
    await touch("touchStart", x + second);
    await touch("touchMove", x - 2 * second);
    await touch("touchEnd");
    await frame(page);
    expected[1].storyboardShots[0].duration = 0.5;
    expected[1].storyboardShots[1].duration = 4.5;
    assert.deepEqual(await segments(), expected, "clamp to the minimum without changing other Shots or Clips");
    await handle.click();
    assert.equal(await page.evaluate(() => window.pickRequests), 0, "resizing must not trigger the empty Shot's image picker");
    await lane.locator(".minimax-storyboard-card").nth(1).click();
    assert.equal(await page.evaluate(() => window.pickRequests), 1, "the card itself still opens the picker");
    assert.deepEqual(writes.filter(path => /\/(generation|tasks)(?:\/|$)/.test(path)), []);
    console.log("PASS", theme, "H3 storyboard drag, touch clamp, cancel, scope, picker");
}, { viewport: { width: 1560, height: 960 }, hasTouch: true });
