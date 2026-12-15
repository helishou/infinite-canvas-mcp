import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// Count actual marker props consumed by React in committed renders. Timings
// are diagnostic only; avoid machine-dependent FPS / wall-clock thresholds.
function installProbe() {
    const previous = new WeakMap();
    window.markers = { updates: 0, renders: 0, ms: 0 };
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true, renderers: new Map(),
        inject(renderer) { this.renderers.set(1, renderer); return 1; },
        onCommitFiberUnmount() {},
        onCommitFiberRoot(_, root) {
            function visit(fiber, inside = false) {
                for (; fiber; fiber = fiber.sibling) {
                    const props = fiber.memoizedProps;
                    if (props?.["data-canvas-viewport-transform"]) continue;
                    const map = props?.["data-canvas-minimap"];
                    if (map || (inside && fiber.type === "div" && fiber.key?.startsWith("tile-"))) {
                        if (previous.get(fiber.stateNode) !== props) {
                            previous.set(fiber.stateNode, props);
                            if (map) {
                                window.markers.renders++;
                                window.markers.ms += fiber.return.actualDuration;
                            } else window.markers.updates++;
                        }
                    }
                    visit(fiber.child, inside || map);
                }
            }
            visit(root.current);
        },
    };
}

const nodes = Array.from({ length: 1200 }, (_, i) => ({
    id: `tile-${i}`, title: `T${i}`, type: "text", metadata: { content: `Note ${i}` },
    width: 220, height: 112, position: { x: i % 40 * 320, y: Math.floor(i / 40) * 230 },
}));
const connections = Array.from({ length: nodes.length / 2 }, (_, i) => ({
    id: `edge-${i}`, fromNodeId: nodes[2 * i].id, toNodeId: nodes[2 * i + 1].id,
}));
const project = {
    id: "overlay-test-main", title: "Minimap", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    nodes, connections, viewport: { x: 160, y: 80, k: 0.8 }, chatSessions: [], activeChatId: null, backgroundMode: "lines",
};
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const near = (a, b, message) => assert.ok(Math.abs(a - b) < 0.1, `${message}: ${a} vs ${b}`);
await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    const map = canvas.locator("[data-canvas-minimap] > div");
    const rect = () => map.evaluate(el => {
        const { left, top, width, height } = el.lastElementChild.style;
        return { x: parseFloat(left), y: parseFloat(top), w: parseFloat(width), h: parseFloat(height), count: el.childElementCount - 1 };
    });
    const view = () => canvas.locator("[data-canvas-viewport-transform]").evaluate(el => {
        const m = new DOMMatrix(getComputedStyle(el).transform);
        const { x, y, width, height } = el.parentElement.getBoundingClientRect();
        return { x: m.e, y: m.f, k: m.a, left: x, top: y, width, height };
    });
    const measure = async (label, paused = false) => {
        if (paused) await page.clock.runFor(34); // two animation frames, well before the wheel idle commit
        else await frame(page);
        const stats = await page.evaluate(() => {
            const result = window.markers;
            window.markers = { updates: 0, renders: 0, ms: 0 };
            return result;
        });
        console.log(theme, label, { ...stats, ms: +stats.ms.toFixed(1) });
        if (label === "open") assert.ok(stats.updates >= nodes.length, "probe observes every marker mount");
        else if (!process.env.RECORD_BASELINE) assert.equal(stats.updates, 0, label);
    };
    await canvas.getByRole("button", { name: "打开小地图", exact: true }).click();
    await map.waitFor();
    await measure("open");
    const original = await rect();
    assert.equal(original.count, nodes.length);
    const edge = canvas.locator('[data-connection-id="edge-20"]');
    const path = await edge.getAttribute("d");
    await canvas.locator('[data-node-id="tile-41"]').click();
    await page.waitForFunction(() => localStorage.getItem("infinite-canvas-selection:overlay-test-main") === '["tile-41"]');
    await measure("select");
    assert.deepEqual(await rect(), original);
    assert.equal(await edge.getAttribute("d"), path);

    const start = await view();
    await page.mouse.move(1020, 480);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(590, 430, { steps: 4 });
    await page.mouse.up({ button: "middle" });
    await measure("pan");
    const panned = await view(), afterPan = await rect();
    near(panned.x, start.x - 430, "main canvas pan");
    near(afterPan.x, original.x + 430 * original.w / start.width, "minimap pan");
    near(afterPan.y, original.y + 50 * original.h / start.height, "minimap pan");

    await page.mouse.move(700, 380);
    // Hold the 500 ms wheel commit across real minimap navigation. Otherwise a
    // slow renderer can finish zooming before pointerdown, masking a snap-back.
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => document.querySelector("[data-canvas-zoom-percent]")?.textContent === "50%");
    await measure("zoom", true);
    const zoomed = await view(), afterZoom = await rect();
    near((700 - zoomed.left - zoomed.x) / zoomed.k, (700 - panned.left - panned.x) / panned.k, "zoom anchor");
    near(afterZoom.w, afterPan.w * panned.k / zoomed.k, "minimap zoom width");
    near(afterZoom.h, afterPan.h * panned.k / zoomed.k, "minimap zoom height");

    const box = await map.boundingBox();
    const navigate = async (x, y) => {
        await page.mouse.move(box.x + 120, box.y + 80);
        await page.mouse.down();
        await page.mouse.move(box.x + x, box.y + y, { steps: 4 });
        await page.mouse.up();
    };
    await navigate(144, 92);
    await measure("navigate", true);
    const dropped = await rect(), droppedView = await view();
    await page.clock.fastForward(501);
    await measure("wheel idle", true);
    const moved = await rect();
    near(moved.x + moved.w / 2, Math.floor(box.x + 144) - box.x, "drag minimap x");
    near(moved.y + moved.h / 2, Math.floor(box.y + 92) - box.y, "drag minimap y");
    assert.deepEqual(moved, dropped, "wheel idle must not rewind the minimap");
    assert.deepEqual(await view(), droppedView, "wheel idle must not rewind the main viewport");

    // Small wheel steps update the DOM without triggering an immediate cull.
    // An uninterrupted step must commit, and the next drag must keep live zoom.
    await page.mouse.move(700, 380);
    const zoomIn = async previous => {
        await page.mouse.wheel(0, -40);
        await page.waitForFunction(k => new DOMMatrix(getComputedStyle(document.querySelector("[data-canvas-viewport-transform]")).transform).a > k, previous.k);
        return view();
    };
    const settled = await zoomIn(droppedView);
    await page.clock.fastForward(501);
    await page.waitForFunction(() => document.querySelector("[data-canvas-zoom-percent]")?.textContent === "52%");
    near((await rect()).w, moved.w * droppedView.k / settled.k, "uninterrupted wheel commits");
    const live = await zoomIn(settled);
    await navigate(132, 86);
    const secondDrop = await view();
    assert.equal(secondDrop.k, live.k, "minimap navigation must preserve latest small wheel zoom");
    await page.clock.fastForward(501);
    await page.clock.resume();
    await measure("second navigation");
    const second = await rect();
    near(second.x + second.w / 2, Math.floor(box.x + 132) - box.x, "second drag minimap x");
    near(second.y + second.h / 2, Math.floor(box.y + 86) - box.y, "second drag minimap y");
    assert.deepEqual(await view(), secondDrop, "stale small wheel must not move or rescale the main viewport");

    await page.mouse.move(700, 380);
    await page.mouse.wheel(0, 6000);
    await page.waitForFunction(() => document.querySelector("[data-canvas-zoom-percent]")?.textContent === "5%");
    await measure("overview");
    assert.equal((await view()).k, 0.05);
    assert.equal(await canvas.locator(".node-element[data-node-id]").count(), nodes.length);
    assert.equal(await canvas.locator("[data-connection-id]").count(), connections.length);
    near((await rect()).w, original.w * start.k / 0.05, "minimap at 5%");

    // Real frontend collaboration path; simulated server deltas. A distant
    // addition changes the map bounds; moving it back restores the old scale.
    const delta = async (revision, operation) => {
        await page.evaluate(detail => window.dispatchEvent(new CustomEvent("backend-event", { detail })),
            { type: "canvas.updated", entityId: project.id, revision, payload: { operations: [operation] } });
        await frame(page);
    };
    const before = await rect();
    await delta(2, { type: "add_node", id: "tile-new", nodeType: "text", position: { x: 40000, y: 0 }, width: 300, height: 120 });
    assert.equal((await rect()).count, nodes.length + 1);
    assert.ok((await rect()).w < before.w / 2);
    await delta(3, { type: "update_node", id: "tile-new", patch: { position: { x: 1400, y: 1020 } } });
    near((await rect()).w, before.w, "collaborator move restores bounds");
    await canvas.locator('[data-node-id="tile-new"]').waitFor();
    await delta(4, { type: "delete_node", id: "tile-new" });
    assert.deepEqual(await rect(), before);
    assert.equal(await canvas.locator('[data-node-id="tile-new"]').count(), 0);
    // Local drag at 5% must move the corresponding marker and connection.
    // One undo must restore both, including the original z-order.
    const node = canvas.locator('[data-node-id="tile-42"]');
    const marker = map.locator(":scope > div").nth(42);
    const link = canvas.locator('[data-connection-id="edge-21"]');
    const initialMarker = await marker.boundingBox(), initialPath = await link.getAttribute("d");
    const target = await node.boundingBox();
    const x = Math.round(target.x + target.width / 2), y = Math.round(target.y + target.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await frame(page);
    await page.mouse.move(x + 40, y + 18, { steps: 3 });
    await page.mouse.up();
    await frame(page);
    const dragged = await marker.boundingBox(), movedNode = await node.boundingBox();
    near(movedNode.x - target.x, 40, "canvas drag x");
    near(movedNode.y - target.y, 18, "canvas drag y");
    near(dragged.x - initialMarker.x, 40 * before.w / start.width, "local marker move x");
    near(dragged.y - initialMarker.y, 18 * before.h / start.height, "local marker move y");
    assert.notEqual(await link.getAttribute("d"), initialPath);
    await canvas.locator(".canvas-create-dock").getByRole("button", { name: "撤销" }).click();
    await frame(page);
    assert.deepEqual(await marker.boundingBox(), initialMarker);
    assert.equal(await link.getAttribute("d"), initialPath);
    await canvas.locator("[data-canvas-minimap]").getByRole("button", { name: "关闭小地图" }).click();
    await map.waitFor({ state: "detached" });
}, { initScript: installProbe, fakeClock: true });
