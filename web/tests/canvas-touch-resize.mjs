import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// node tests/canvas-touch-resize.mjs [--desktop | --wide] [--image]
// Exercise real pointer capture and the canvas undo stack, with isolated services.
const desktop = process.argv.includes("--desktop");
const image = process.argv.includes("--image");
const viewport = desktop ? { width: 1366, height: 768 } : process.argv.includes("--wide") ? { width: 390, height: 844 } : { width: 320, height: 568 };
const project = {
    id: "overlay-test-main", title: "调整节点大小", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: 0.8 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines",
    nodes: [{
        id: "source", title: "屋檐", type: image ? "image" : "text", position: { x: 72, y: 220 },
        width: image ? 190 : 230, height: image ? 190 : 160,
        metadata: image ? { content: "/logo.svg", naturalWidth: 64, naturalHeight: 64 } : { content: "雨从屋檐落下。" },
    }],
};
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const check = (actual, expected, label) => {
    for (const [key, value] of Object.entries(expected)) assert.ok(Math.abs(actual[key] - value) <= 1, `${label}: ${key} ${actual[key]} vs ${value}`);
};

await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    const session = await page.context().newCDPSession(page);
    const touch = (type, ...points) => session.send("Input.dispatchTouchEvent", {
        type, touchPoints: points.map(([x, y], id) => ({ id, x, y, radiusX: 4, radiusY: 4 })),
    });
    const tap = element => desktop ? element.click() : element.tap();
    const source = canvas.locator('[data-node-id="source"]').first();
    const toolbar = canvas.locator("[data-canvas-node-toolbar]");
    const dock = canvas.locator(".canvas-create-dock");
    const undo = dock.getByRole("button", { name: "撤销" });
    const snapshot = name => process.env.SNAP ? page.screenshot({ path: `${process.env.SNAP}/${theme}-${viewport.width}-${project.nodes[0].type}-${name}.png` }) : undefined;
    const down = async corner => {
        const handle = source.locator(`[data-resize-handle="${corner}"]`);
        const box = await handle.boundingBox();
        const point = [box.x + box.width / 2, box.y + box.height / 2];
        assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.dataset.resizeHandle, point), corner);
        if (desktop) {
            await page.mouse.move(...point);
            await page.mouse.down();
        } else {
            assert.ok(box.width >= 44 && box.height >= 44);
            await touch("touchStart", point);
        }
        return point;
    };
    const move = async point => {
        if (desktop) await page.mouse.move(...point, { steps: 4 });
        else await touch("touchMove", point);
        await frame(page);
    };
    const release = async () => {
        if (desktop) await page.mouse.up();
        else await touch("touchEnd");
        await frame(page);
    };
    page.setDefaultTimeout(6000);
    await frame(page);
    await tap(source);
    await toolbar.waitFor();
    await canvas.locator("[data-canvas-node-panel]").first().waitFor();
    await frame(page);
    if (image) await source.locator("img").first().evaluate(el => el.decode());
    const before = await source.boundingBox();
    await snapshot("before");

    const [left, top] = await down("top-left");
    await move([left - 16, top - 12]);
    check(await source.boundingBox(), { width: before.width + 16 }, "live preview");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await release();
    check(await source.boundingBox(), before, "blur");
    assert.ok(await undo.isDisabled(), "blur must not commit a resize");

    if (!desktop) {
        const [x, y] = await down("bottom-right");
        await move([x + 3, y + 4]);
        await release();
        check(await source.boundingBox(), before, "finger jitter");
        await down("bottom-right");
        await move([x + 24, y + 12]);
        check(await source.boundingBox(), { width: before.width + 24 }, "preview");
        await touch("touchCancel");
        await frame(page);
        check(await source.boundingBox(), before, "cancel");
        assert.ok(await undo.isDisabled(), "a cancelled preview must not consume an undo");
    }

    for (const [corner, dx, dy] of [["bottom-right", 32, 20], ["top-left", -16, -12], ["top-right", -16, 12], ["bottom-left", 16, -12]]) {
        const prev = await source.boundingBox();
        const [x, y] = await down(corner);
        const width = prev.width + (corner.endsWith("left") ? -dx : dx);
        const height = image ? width : prev.height + (corner.startsWith("top") ? -dy : dy);
        const expected = { x: prev.x + (corner.endsWith("left") ? dx : 0), y: prev.y + (corner.startsWith("top") ? prev.height - height : 0), width, height };
        await move([x + dx, y + dy]);
        check(await source.boundingBox(), expected, `${corner} preview`);
        await release();
        check(await source.boundingBox(), expected, `${corner} release`);
        await toolbar.waitFor();
        if (corner === "bottom-right") {
            await snapshot("after");
            // A tap finishes before the compatibility click and history render
            // are guaranteed to settle. Wait for the actual undo/redo state.
            const redo = dock.getByRole("button", { name: "重做", disabled: false });
            if (!desktop) {
                // Reproduce Chromium delivering touchend without the following
                // compatibility click after a drag. Do not retry the tap.
                await page.evaluate(() => window.addEventListener("touchend", event => event.preventDefault(), { once: true, passive: false }));
            }
            await tap(undo);
            await redo.waitFor();
            assert.ok(await undo.isDisabled(), "one resize must take exactly one history entry");
            check(await source.boundingBox(), before, "one undo");
            if (!desktop) {
                // Other devices also emit a compatibility click after touchend.
                // Replay it while the button is still enabled, before React commits.
                await redo.evaluate(el => el.addEventListener("click", () => {
                    const accepted = el.dispatchEvent(new PointerEvent("click", { pointerType: "touch", bubbles: true, cancelable: true, detail: 1 }));
                    el.dataset.duplicate = accepted ? "accepted" : "prevented";
                }, { once: true }));
            }
            await tap(redo);
            await dock.getByRole("button", { name: "重做", disabled: true }).waitFor();
            if (!desktop) assert.equal(await dock.getByRole("button", { name: "重做" }).getAttribute("data-duplicate"), "prevented");
            assert.ok(await undo.isEnabled(), "redo returns the resize to history");
            check(await source.boundingBox(), expected, "redo");
            await undo.press("Enter");
            await redo.waitFor();
            check(await source.boundingBox(), before, "keyboard undo");
            await redo.press("Enter");
            await dock.getByRole("button", { name: "重做", disabled: true }).waitFor();
            check(await source.boundingBox(), expected, "keyboard redo");
            if (!desktop) {
                const box = await undo.boundingBox();
                await touch("touchStart", [box.x + box.width / 2, box.y + box.height / 2]);
                await touch("touchCancel");
                await frame(page);
                check(await source.boundingBox(), expected, "cancelled undo tap");
                assert.ok(await undo.isEnabled(), "cancelled tap must keep the current history entry");
            }
        }
    }

    if (!desktop) {
        const prev = await source.boundingBox();
        const [x, y] = await down("bottom-right");
        const p = [x + 16, y + 12];
        await move(p);
        check(await source.boundingBox(), { width: prev.width + 16 }, "preview before pinch");
        await touch("touchStart", p, [p[0] - 96, p[1]]);
        await frame(page);
        check(await source.boundingBox(), prev, "pinch cancels resize");
        await touch("touchMove", [p[0] + 16, p[1]], [p[0] - 112, p[1]]);
        await release();
        check(await source.boundingBox(), { width: prev.width * 4 / 3, height: prev.height * 4 / 3 }, "pinch from corner");
        assert.equal(await page.evaluate(() => visualViewport.scale), 1);
    }
    assert.equal(await canvas.locator("[data-connection-create-menu]").count(), 0);
    console.log(`${theme} ${viewport.width}px ${project.nodes[0].type}: four corners, undo/redo, ${desktop ? "mouse" : "jitter, cancel and pinch"}`);
}, { viewport, hasTouch: !desktop, isMobile: !desktop });
