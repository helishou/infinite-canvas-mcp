import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

// Run from web/: node tests/canvas-entity-editor.mjs
// Uses the installed Playwright Chromium, or CHROMIUM_PATH for an existing local executable.
const avatar = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#765432"/></svg>');
const project = {
    id: "overlay-test-main", title: "Entity fixture", revision: 1,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: 1 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false,
    nodes: ["character", "scene", "prop", "image"].map((type, i) => ({
        id: type, type, title: type, position: { x: 115 + 265 * i, y: 270 }, width: 200, height: 170,
        metadata: type === "image" ? { content: avatar, status: "success" } : {},
    })),
};

await checkCanvasSurface(project, async ({ page, theme, writes }) => {
    const modal = page.locator(".ant-modal:visible");
    const notice = page.locator(".canvas-mode-notice:visible");
    const source = page.locator('[data-node-id="image"]');
    await source.waitFor();
    for (const type of ["character", "scene", "prop"]) {
        const target = page.locator(`[data-node-id="${type}"]`);
        await target.dblclick();
        await modal.waitFor();
        await modal.getByRole("textbox").first().fill("unsaved-" + type);
        if (type === "character") await modal.getByRole("button", { name: "形象" }).click();
        const pick = modal.getByRole("button", { name: /从画布添加|从画布选择/ }).first();
        await pick.click();
        await notice.waitFor();
        await modal.waitFor({ state: "hidden" });
        assert.match(await notice.innerText(), new RegExp(type));
        if (type === "scene") await notice.click();
        else await page.keyboard.press("Escape");
        await modal.waitFor();
        await pick.click();
        await notice.waitFor();
        await source.click();
        await modal.locator("img").first().waitFor();
        assert.equal(await modal.locator("img").count(), 1, type + " picked only once");
        if (type === "scene") {
            await modal.getByRole("button", { name: "从画布添加" }).last().click();
            await notice.waitFor();
            await source.click();
            await modal.locator("img").nth(1).waitFor();
        }
        if (type === "character") await modal.getByRole("button", { name: "设定" }).click();
        assert.equal(await modal.getByRole("textbox").first().inputValue(), "unsaved-" + type);
        await modal.locator(".ant-modal-close").click();
        await modal.waitFor({ state: "hidden" });
        console.log("passed", theme, type);
    }
    assert.deepEqual(writes.filter(path => /\/(generation|tasks|ops)(?:\/|$)/.test(path)), []);
});
