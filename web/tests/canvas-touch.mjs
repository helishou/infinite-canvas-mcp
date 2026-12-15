import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// Run with node tests/canvas-touch.mjs (optional: --desktop, --h3, --wide).
// The shared WorkbenchCanvas fixture mocks every service, including persistence.
const desktop = process.argv.includes("--desktop");
const h3 = process.argv.includes("--h3");
const viewport = desktop ? { width: 1366, height: 768 } : process.argv.includes("--wide") ? { width: 390, height: 844 } : { width: 320, height: 568 };
const project = {
    id: "overlay-test-main", title: "触控画布", revision: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: h3 ? 0.075 : 0.8 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines",
    nodes: h3 ? [
        { id: "h3", title: "夜雨", type: "minimax-h3:video", position: { x: 1080, y: 2270 }, width: 1200, height: 1100, metadata: { segments: [{ id: "clip-1", duration: 5, prompt: "夜色中的船" }] } },
    ] : [
        { id: "note", title: "镜头备注", type: "text", position: { x: 48, y: 198 }, width: 230, height: 110, metadata: { content: "雨从屋檐落下。" } },
        { id: "target", title: "场景参考", type: "image", position: { x: 108, y: 435 }, width: 220, height: 134, metadata: {} },
    ],
};

const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const center = async element => {
    const box = await element.boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
};
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 1, `${label}: ${actual} vs ${expected}`);
const inside = async (element, bounds) => {
    const rect = await element.boundingBox();
    assert.ok(rect && rect.width > 0 && rect.height > 0 && rect.x >= bounds.x - 1 && rect.y >= bounds.y - 1 &&
        rect.x + rect.width <= bounds.x + bounds.width + 1 && rect.y + rect.height <= bounds.y + bounds.height + 1, JSON.stringify({ rect, bounds }));
    return rect;
};

await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    const session = await page.context().newCDPSession(page);
    // Browser-native pointer streams, including cancellation, hit testing and compatibility clicks.
    const touch = (type, ...points) => session.send("Input.dispatchTouchEvent", {
        type, touchPoints: points.map(([x, y], id) => ({ id, x, y, radiusX: 4, radiusY: 4 })),
    });
    const tap = element => desktop ? element.click() : element.tap();
    const swipe = async (start, end) => {
        if (desktop) {
            await page.mouse.move(...start);
            await page.mouse.down();
            await frame(page);
            await page.mouse.move(...end, { steps: 6 });
            await page.mouse.up();
        } else {
            await touch("touchStart", start);
            for (let i = 1; i <= 6; ++i) await touch("touchMove", start.map((v, j) => v + (end[j] - v) * i / 6));
            await touch("touchEnd");
        }
        await frame(page);
    };
    const snapshot = name => process.env.SNAP ? page.screenshot({ path: `${process.env.SNAP}/${theme}-${viewport.width}-${project.nodes[0].id}-${name}.png` }) : undefined;
    const node = id => canvas.locator(`[data-node-id="${id}"]`).first();
    const source = node(project.nodes[0].id);
    const panel = canvas.locator("[data-canvas-node-panel]").first();
    const toolbar = canvas.locator("[data-canvas-node-toolbar]");
    const stage = await canvas.locator("[data-canvas-interaction-surface]").boundingBox();
    const dock = canvas.locator(".canvas-create-dock");
    const dockTop = (await dock.boundingBox()).y;
    const moveNode = async (dx, dy, surface = source) => {
        const [x, y] = await center(source);
        const start = surface === source ? [x, y] : await center(surface);
        if (surface !== source) {
            assert.ok(await surface.evaluate((el, [sx, sy]) => el.contains(document.elementFromPoint(sx, sy)), start),
                "the drag must start on the exposed node surface");
        }
        await swipe(start, [start[0] + dx, start[1] + dy]);
        const [x2, y2] = await center(source);
        near(x2, x + dx, "drag x");
        near(y2, y + dy, "drag y");
    };
    page.setDefaultTimeout(6000);
    await frame(page);
    if (!desktop) {
        await moveNode(44, 35);
        assert.equal(await panel.count(), 0, "dragging must not open the editor");
    }
    const beforeTap = await center(source);
    await tap(source);
    await toolbar.waitFor();
    if (!h3) await panel.getByRole("button").first().waitFor();
    await frame(page);
    const afterTap = await center(source);
    near(afterTap[0], beforeTap[0], "tap x");
    near(afterTap[1], beforeTap[1], "tap y");
    const bar = await inside(toolbar, stage);
    const selection = canvas.locator(".canvas-selection-actions");
    if (!desktop && await selection.count()) {
        const actions = await inside(selection, stage);
        assert.ok(actions.y >= 56 && actions.y + actions.height <= bar.y, "selection actions must clear header and toolbar");
    }
    if (!desktop && !h3) {
        const panelRect = await inside(panel, stage);
        assert.ok(panelRect.y + panelRect.height < dockTop, "editor must clear the docks");
        assert.ok(panelRect.height >= 96);
        assert.ok(await panel.locator(".canvas-authored-prompt").evaluate(el => el.scrollHeight <= el.clientHeight + 1), "sync status must not overlap the settings row");
    }
    const port = source.locator('[data-connection-handle="right"]');
    const hit = await port.boundingBox();
    if (!desktop) assert.ok(hit.width >= 44 && hit.height >= 44);
    await snapshot("selected");
    const more = toolbar.locator("button[aria-expanded]").last();
    await tap(more);
    const menu = page.locator(".canvas-node-actions-menu").getByRole("menu");
    const firstAction = menu.getByRole("menuitem").first();
    // Positioning can expose the menu before the scale(0) entry frame.
    await page.waitForFunction(() => [...document.querySelectorAll(".canvas-node-actions-menu [role=menu]")].some(element => {
        const popup = element.closest(".ant-dropdown");
        const rect = element.getBoundingClientRect();
        return popup && getComputedStyle(popup).opacity === "1" && rect.width > 0 && rect.height > 0;
    }));
    await firstAction.click({ trial: true });
    assert.equal(await more.getAttribute("aria-expanded"), "true");
    await inside(menu, { x: 0, y: 0, ...viewport });
    if (!desktop) assert.ok(await firstAction.evaluate(el => el.offsetHeight >= 44));
    await snapshot("more");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.equal(await more.getAttribute("aria-expanded"), "false");

    // The selected H3 now has its full renderer. Its geometric center can move
    // onto the interactive timeline when pane sizes change. Use the empty output
    // area to exercise dragging from the body, even away from the title handle.
    const dragSurface = h3 ? source.locator(".minimax-library-empty") : source;
    await moveNode(-24, 18, dragSurface);
    if (h3) await moveNode(12, -8, dragSurface);
    if (!h3) {
        await swipe(await center(port), await center(node("target")));
        assert.equal(await canvas.locator("[data-connection-id]").count(), 1);
    }
    const popup = canvas.locator("[data-connection-create-menu]");
    const drop = [stage.x + stage.width - 13, desktop ? 630 : dockTop - 4];
    await swipe(await center(port), drop);
    await popup.waitFor();
    assert.equal(await canvas.locator(".node-element").count(), project.nodes.length, "the release that opens the menu must not select an option");
    const rect = await inside(popup, stage);
    near(rect.width, 240, "screen-sized create menu");
    assert.doesNotMatch(await popup.innerText(), /canvas\./);
    assert.equal(await popup.getByRole("button").count(), 9);
    if (!desktop) {
        assert.ok(rect.y + rect.height < dockTop);
        const x = rect.x + rect.width / 2;
        if (await popup.evaluate(el => el.scrollHeight > el.clientHeight)) {
            await swipe([x, rect.y + rect.height - 60], [x, rect.y + 80]);
            await inside(popup.getByRole("button").last(), rect);
            await swipe([x, rect.y + 80], [x, rect.y + rect.height - 60]);
        }
        await snapshot("create");
        await tap(popup.getByRole("button").first());
    } else {
        await page.keyboard.press("Escape");
    }
    await popup.waitFor({ state: "hidden" });
    assert.equal(await canvas.locator(".node-element").count(), project.nodes.length, "scroll and close are not create commands");

    if (!desktop) {
        await tap(dock.locator("button").first());
        const beforePan = await center(source);
        await swipe([277, 314], [241, 277]);
        const [a, b] = await center(source);
        near(a, beforePan[0] - 36, "hand tool x");
        near(b, beforePan[1] - 37, "hand tool y");
        const original = await source.boundingBox();
        // Begin dragging, then introduce a second contact. The camera should take
        // over, reverting the preview and scaling the original node about the midpoint.
        await touch("touchStart", [a, b]);
        await touch("touchMove", [a + 15, b - 6]);
        await frame(page);
        near((await source.boundingBox()).x, original.x + 15, "live drag preview");
        await touch("touchStart", [a + 15, b - 6], [a + 105, b - 6]);
        await touch("touchMove", [a - 9, b - 6], [a + 129, b - 6]);
        await touch("touchMove", [a - 30, b - 6], [a + 150, b - 6]);
        await touch("touchEnd");
        await frame(page);
        const scaled = await source.boundingBox();
        near(scaled.width, original.width * 2, "canvas zoom");
        near(scaled.x, 2 * original.x - (a + 60), "pinch anchor x");
        near(scaled.y, 2 * original.y - (b - 6), "pinch anchor y");
        assert.equal(await page.evaluate(() => visualViewport.scale), 1, "browser must not pinch-zoom");
        assert.equal(await panel.count(), 0);
        assert.equal(await popup.count(), 0);
        await snapshot("pinch");
    }

    // The fixture creates local nodes only. On a phone, explicitly replay the
    // extra compatibility click some devices deliver, while the menu is mounted.
    if (!h3) {
        await swipe(await center(port), [drop[0], 118]);
        await popup.waitFor();
        const option = popup.getByRole("button").nth(3);
        if (desktop) {
            await option.focus();
            await page.keyboard.press("Enter");
        } else {
            // Inject before React can unmount the popup, while both clicks could still reach onCreate.
            await popup.evaluate(el => {
                el.addEventListener("click", event => {
                    const accepted = event.target.dispatchEvent(new PointerEvent("click", {
                        pointerType: "touch", bubbles: true, cancelable: true, detail: 1,
                    }));
                    document.body.dataset.canvasDuplicateClick = accepted ? "accepted" : "prevented";
                }, { once: true });
            });
            await tap(option);
            assert.equal(await page.locator("body").getAttribute("data-canvas-duplicate-click"), "prevented");
        }
        await popup.waitFor({ state: "hidden" });
        await frame(page);
        assert.equal(await canvas.locator(".node-element").count(), project.nodes.length + 1, "one creation command per gesture");
    }
    console.log(`${theme} ${viewport.width}px ${project.nodes[0].id}: selected, moved, connected/menu, ${desktop ? "mouse" : "touch + pinch"}; handle=${hit.width.toFixed(1)}, popup=${rect.width}x${rect.height}`);
}, { viewport, hasTouch: !desktop, isMobile: !desktop });
