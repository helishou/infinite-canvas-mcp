import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// A slow frame must not turn the penultimate preview into the saved position.
// Use real Chromium touch/mouse streams and the app's own undo stack.
const desktop = process.argv.includes("--desktop");
const viewport = desktop ? { width: 1280, height: 800 } : { width: 390, height: 844 };
const project = {
    id: "overlay-test-main", title: "松手落点", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: desktop ? 320 : 0, y: 0, k: 0.8 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines",
    nodes: [
        { id: "locked", title: "锁定组", type: "group", position: { x: 205, y: 190 }, width: 235, height: 290, metadata: { groupLocked: true, orderedGroup: true, orderedGroupColumns: 1, groupSlots: ["inside"] } },
        { id: "inside", title: "组内", type: "text", position: { x: 246, y: 248 }, width: 152, height: 92, metadata: { content: "组内", groupId: "locked" } },
        { id: "note", title: "备注", type: "text", position: { x: 28, y: 248 }, width: 152, height: 92, metadata: { content: "雨。" } },
    ],
};
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const check = (actual, expected, label) => {
    for (const [key, value] of Object.entries(expected)) assert.ok(Math.abs(actual[key] - value) <= 1, `${label}: ${key} ${actual[key]} vs ${value}`);
};
await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    const session = await page.context().newCDPSession(page);
    const touch = (type, point) => session.send("Input.dispatchTouchEvent", {
        type, touchPoints: point ? [{ id: 0, x: point[0], y: point[1], radiusX: 4, radiusY: 4 }] : [],
    });
    const node = id => canvas.locator(`[data-node-id="${id}"]`).first();
    const source = node("note"), inside = node("inside");
    const undo = canvas.locator(".canvas-create-dock").getByRole("button", { name: "撤销" });
    const center = rect => [rect.x + rect.width / 2, rect.y + rect.height / 2];
    const start = async ([x, y]) => {
        if (desktop) {
            await page.mouse.move(x, y);
            await page.mouse.down();
            await frame(page);
        } else await touch("touchStart", [x, y]);
    };
    const move = point => desktop ? page.mouse.move(...point) : touch("touchMove", point);
    const end = () => desktop ? page.mouse.up() : touch("touchEnd");
    await frame(page);
    const before = await source.boundingBox(), slot = await inside.boundingBox();
    const [x, y] = center(before);
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-node-id]")?.dataset.nodeId, [x, y]);
    assert.equal(hit, "note", "start on the node, clear of the desktop dock");
    await start([x, y]);
    await move([x, y + 30]);
    await frame(page);
    check(await source.boundingBox(), { y: before.y + 30 }, "first preview");
    // Hold the next animation frame, but not the pointer stream.
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await move([x, y + 85]);
    await end();
    await page.clock.resume();
    await frame(page);
    check(await source.boundingBox(), { y: before.y + 85 }, "release, not last paint");
    await (desktop ? undo.click() : undo.tap());
    await frame(page);
    check(await source.boundingBox(), before, "undo");
    assert.ok(await undo.isDisabled(), "one drag is one history entry");

    await start([x, y]);
    await move([x + 42, y]);
    await move(center(slot));
    await frame(page);
    assert.equal(await canvas.getByText("第 1 格", { exact: true }).count(), 0, "must not preview a replacement");
    await end();
    await frame(page);
    check(await inside.boundingBox(), slot, "a locked slot must not be replaced");
    check(await source.boundingBox(), { x: slot.x, y: slot.y }, "free node can overlap but is not snapped into the group");
    console.log(theme, desktop ? "mouse" : "touch", "release position, undo, locked slot");
}, { viewport, hasTouch: !desktop, isMobile: !desktop });
