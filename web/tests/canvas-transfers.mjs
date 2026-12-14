import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// Run from web/: CHROMIUM_PATH=/path/to/chromium node tests/canvas-transfers.mjs
const avatar = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#765432"/></svg>');
const project = {
    id: "overlay-test-main", title: "Canvas transfer fixture", revision: 1,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: 1 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false,
    nodes: [{ id: "smart", type: "config", title: "Smart generation", position: { x: 200, y: 180 }, width: 260, height: 160,
        metadata: { smart: true, generationMode: "image", status: "success", content: avatar } }],
};

await checkCanvasSurface(project, async ({ page, canvas, theme, writes }) => {
    const surface = canvas.locator("[data-canvas-interaction-surface]");
    const smart = canvas.locator('[data-node-id="smart"]');
    await smart.waitFor();
    const director = page.locator('button[aria-controls="canvas-director-dialog"]');
    await director.waitFor();
    assert.equal(await director.isEnabled(), true);
    await smart.click();
    const popup = canvas.locator('[data-canvas-node-panel-kind="smart-generation"]');
    await popup.waitFor();
    const nodeRect = await smart.boundingBox(), panelRect = await popup.boundingBox();
    assert.ok(panelRect.y >= nodeRect.y + nodeRect.height - 1, "panel belongs below the selected node");
    await page.keyboard.press("Escape");

    // Drag an archived video from a browser drag source with the same payload as an H3 output.
    await page.evaluate(() => {
        const handle = document.createElement("button");
        handle.id = "drag-output";
        handle.style.cssText = "position:fixed;left:100px;top:80px;z-index:9999";
        handle.draggable = true;
        handle.innerText = "Clip";
        handle.addEventListener("dragstart", event => {
            event.dataTransfer.setData("application/x-infinite-canvas-ref", JSON.stringify({
                type: "video", name: "Dropped Clip", storageKey: "clip-output.mp4", width: 1600, height: 900,
            }));
        });
        document.body.append(handle);
    });
    await page.locator("#drag-output").dragTo(surface, { targetPosition: { x: 900, y: 265 } });
    const clip = canvas.locator('[data-node-id^="video-"]');
    await clip.waitFor();
    assert.equal(await clip.count(), 1);
    const clipRect = await clip.boundingBox();
    assert.ok(Math.abs(clipRect.width / clipRect.height - 16 / 9) < 0.01);
    const storedKey = await clip.evaluate(async el => {
        const { useCanvasStore } = await import("/src/stores/canvas/use-canvas-store.ts");
        return useCanvasStore.getState().projects.find(item => item.id === "overlay-test-main")
            ?.nodes.find(node => node.id === el.dataset.nodeId)?.metadata?.storageKey;
    });
    assert.equal(storedKey, "clip-output.mp4");
    await page.keyboard.press("Escape");
    const serialized = JSON.stringify({ format: "application/x-infinite-canvas-nodes", version: 1, nodes: project.nodes, connections: [] });
    const paste = () => page.evaluate(text => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", text);
        return !document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, serialized);
    assert.equal(await paste(), true);
    await canvas.locator('[data-node-id^="config-"]').waitFor();
    await page.getByRole("button", { name: "打开画布菜单" }).click();
    await page.getByText("返回制作首页", { exact: true }).click();
    await page.locator('[data-canvas-active="false"]').waitFor({ state: "attached" });
    assert.equal(await paste(), false, "hidden canvas must not consume paste");
    await page.getByRole("button", { name: "展开画布", exact: true }).click();
    await clip.waitFor();
    assert.equal(await canvas.locator('[data-node-id^="config-"]').count(), 1);
    assert.deepEqual(writes.filter(path => /\/(generation|tasks|media)(?:\/|$)/.test(path)), []);
    console.log("passed", theme, "Director, panel, Clip drop, paste, collapse and restore");
}, { director: true });
