import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

const lane = process.argv.includes("--narrow") ? "narrow" : process.argv.includes("--low") ? "low" : "desktop";
const measureOnly = process.argv.includes("--measure");
const small = lane === "narrow";
const low = lane === "low";
const vp = small ? { width: 390, height: 844 } : low ? { width: 800, height: 760 } : { width: 1440, height: 960 };
const k = small ? 0.31 : low ? 0.075 : 0.62;
const project = {
    id: "overlay-test-main", title: "灯火中的分镜", revision: 1, createdAt: "", updatedAt: "",
    viewport: { x: 0, y: 0, k }, nodes: [{
        id: "h3-layout", type: "minimax-h3:video", title: "第二场 · 雨夜的院落", position: { x: low ? 2800 : 48, y: low ? 2150 : small ? 270 : 154 },
        width: small ? 1130 : 1960, height: 1080,
        metadata: { segments: [
            { id: "clip-1", duration: 5, prompt: "夜色渐深，走廊的灯火被风吹灭。", mode: "ref2va", status: "idle" },
            { id: "clip-2", duration: 6, prompt: "远处有人转身，衣袖扫过雨水。", mode: "t2va", status: "idle" },
        ] },
    }], connections: [], chatSessions: [], activeChatId: null, backgroundMode: "dots",
};
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
if (process.env.SNAP) await mkdir(process.env.SNAP, { recursive: true });

await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    page.setDefaultTimeout(8_000);
    const node = canvas.locator('[data-node-id="h3-layout"]');
    const root = node.locator(".minimax-canvas-workbench");
    const shot = async name => {
        if (process.env.SNAP) await page.screenshot({ path: path.join(process.env.SNAP, [theme, lane, name].join("-") + ".png") });
    };
    const drag = async (target, dx, dy) => {
        const box = await target.boundingBox();
        assert.ok(box);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 8 });
        await page.mouse.up();
        await frame(page);
    };
    if (low) {
        await node.click();
        await root.waitFor();
        await frame(page);
        for (const [dx, dy] of [[42, 38], [-16, 24]]) {
            const before = await node.boundingBox();
            await drag(root.locator(".minimax-library-empty"), dx, dy);
            const after = await node.boundingBox();
            assert.ok(Math.abs(after.x - before.x - dx) < 2 && Math.abs(after.y - before.y - dy) < 2, "selected overview stays draggable at low zoom");
        }
        assert.equal(await node.locator("[data-canvas-node-panel]").count(), 0);
        await shot("dragged");
        console.log(lane, theme, "selected node drags twice without opening a panel");
        return;
    }
    await root.locator(".minimax-clip-parameters").waitFor();
    await page.evaluate(() => document.fonts.ready);
    await frame(page);
    const metrics = await root.evaluate(el => {
        const by = sel => el.querySelector(sel);
        const rect = target => {
            const { x, y, width, height, right } = target.getBoundingClientRect();
            return { x, y, width, height, right };
        };
        const body = by(".minimax-wb-body");
        const label = by(".minimax-clip-parameters .minimax-section-label");
        const button = by(".minimax-wb-toolbar .minimax-top-actions > button");
        const font = target => parseFloat(getComputedStyle(target).fontSize);
        const params = by(".minimax-prompt-side");
        const panel = by(".minimax-clip-parameters");
        const model = by("[data-control='视觉风格模板']");
        return {
            zoom: el.getBoundingClientRect().width / el.offsetWidth,
            node: rect(el), preview: rect(by(".minimax-player-stage")), clip: rect(by(".minimax-current-panel")),
            params: rect(params), toolbar: rect(by(".minimax-wb-toolbar")), transfer: rect(label), button: rect(button),
            font: font(label), title: font(by(".minimax-brand")), fields: model ? rect(model) : undefined,
            grid: getComputedStyle(body).gridTemplateColumns, rowHeights: getComputedStyle(body).gridTemplateRows,
            panelClient: panel.clientWidth, panelScroll: panel.scrollWidth, labelClient: label.clientWidth, labelScroll: label.scrollWidth,
        };
    });
    console.log(lane, theme, JSON.stringify(metrics));
    await shot("main");
    if (measureOnly) return;
    assert.ok(metrics.preview.right <= metrics.clip.x + 1 && metrics.clip.right <= metrics.params.x + 1, "workspace panes must not overlap");
    assert.ok(metrics.labelScroll <= metrics.labelClient + 2, "settings header cannot spill into another pane");
    assert.ok(metrics.panelScroll <= metrics.panelClient + 2, "parameter area cannot clip controls horizontally");
    assert.ok(metrics.font >= (small ? 16 : 18) && metrics.title >= 20);
    assert.ok(metrics.button.width / metrics.zoom >= 44 - 1);
    if (!small) {
        assert.ok(metrics.params.width / metrics.zoom >= 560);
        assert.ok(metrics.preview.height / metrics.zoom >= 320);
    }
    const scopes = root.locator(".nfh3-settings-scope-control");
    const action = async locator => small ? locator.tap() : locator.click();
    await action(scopes.getByRole("button").last());
    assert.equal(await scopes.getByRole("button").last().getAttribute("aria-pressed"), "true");
    if (small) {
        // A touch synthesizes mouseover between pointerup and click. The generic
        // toolbar used to appear over this exact scope button and swallow the tap.
        const toolbar = canvas.locator("[data-canvas-node-toolbar]");
        await toolbar.waitFor();
        const bar = await toolbar.boundingBox();
        const box = await node.boundingBox();
        assert.ok(bar.y >= box.y + box.height && bar.y + bar.height <= vp.height - 112, "hover toolbar sits below H3 and above the dock");
        await root.locator(".nfh3-settings-model .ant-select").tap();
        const dropdown = page.locator(".ant-select-dropdown:visible");
        await dropdown.waitFor();
        await frame(page);
        const popup = await dropdown.boundingBox();
        assert.ok(popup.x >= -1 && popup.x + popup.width <= vp.width + 1, "model dropdown stays in the narrow viewport");
        await page.touchscreen.tap(120, 650);
        await dropdown.waitFor({ state: "hidden" });
        assert.equal(await scopes.getByRole("button").last().getAttribute("aria-pressed"), "true");
    }
    await action(scopes.getByRole("button").first());
    assert.equal(await scopes.getByRole("button").first().getAttribute("aria-pressed"), "true");
    const clips = root.locator(".minimax-tl-clip");
    await action(clips.nth(1));
    assert.match(await clips.nth(1).getAttribute("class"), /\bactive\b/);
    await action(clips.first());
    assert.match(await clips.first().getAttribute("class"), /\bactive\b/);
    if (!small) {
        const previous = await node.boundingBox();
        await drag(root.locator(".minimax-wb-toolbar"), 25, 18);
        const moved = await node.boundingBox();
        assert.ok(Math.abs(moved.x - previous.x - 25) < 2 && Math.abs(moved.y - previous.y - 18) < 2, "normal-size toolbar drag still moves the node");
        const storageKey = "canvas-plugin-view:overlay-test-main:h3-layout";
        const pane = root.locator('[data-h3-pane-handle="promptW"]');
        const before = (await node.boundingBox()).width;
        await drag(pane, -42, 0);
        await page.waitForFunction(key => (JSON.parse(localStorage.getItem(key) || "{}").minimaxPromptW || 0) > 600, storageKey);
        const changed = await root.locator(".minimax-prompt-side").boundingBox();
        assert.ok(changed.width > metrics.params.width + 15, "settings divider visibly moves");
        assert.equal(Math.round((await node.boundingBox()).width), Math.round(before), "resizing a pane cannot resize the canvas");
        await page.reload();
        await page.getByRole("button", { name: "打开画布", exact: true }).click();
        await root.waitFor();
        const restored = await root.locator(".minimax-prompt-side").boundingBox();
        assert.ok(Math.abs(restored.width - changed.width) < 2, "pane width survives page reload");
    }
}, { viewport: vp, hasTouch: small, isMobile: small });
