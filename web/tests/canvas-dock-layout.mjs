import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

const project = {
    id: "overlay-test-main", title: "画布工具栏布局", revision: 1,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: 1 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines",
    nodes: [{ id: "note", title: "镜头备注", type: "text", position: { x: 30, y: 170 }, width: 200, height: 100, metadata: { content: "镜头备注" } }],
};

await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    for (const width of [320, 390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 840 });
        const a = await canvas.locator("[data-canvas-create-tools]").boundingBox();
        const b = await canvas.locator("[data-canvas-zoom-controls] > div:first-child").boundingBox();
        const shell = await canvas.boundingBox();
        assert.ok(a && b && shell);
        const overlapX = Math.min(a.x+a.width, b.x+b.width)-Math.max(a.x,b.x);
        const overlapY = Math.min(a.y+a.height, b.y+b.height)-Math.max(a.y,b.y);
        console.log(JSON.stringify({theme,width,overlapX,overlapY}));
        if (!process.env.RECORD_BASELINE) {
            assert.ok(overlapX <= 0 || overlapY <= 0, `${theme} ${width}px: tool docks cover each other`);
            for (const d of [a,b]) assert.ok(d.x >= shell.x && d.x+d.width <= shell.x+shell.width+1, `${theme} ${width}px: dock overflow`);
            const clickable = await canvas.locator("[data-canvas-create-tools] button,[data-canvas-zoom-controls] button").evaluateAll(buttons => buttons.flatMap(button => {
                const rect = button.getBoundingClientRect();
                const hit = document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2);
                return button.disabled || button.contains(hit) ? [] : [{label:button.getAttribute("aria-label")||button.textContent, x:rect.x,y:rect.y, hit:hit?.outerHTML.slice(0,260)}];
            }));
            assert.deepEqual(clickable, [], `${theme} ${width}px: a tool is obscured`);
        }
    }
    if (!process.env.RECORD_BASELINE) {
        await page.setViewportSize({ width: 390, height: 840 });
        await canvas.getByRole("button", { name: "画布外观", exact: true }).tap();
        await page.keyboard.press("Escape");
        await canvas.getByRole("button", { name: "快捷键", exact: true }).tap();
        await page.getByRole("dialog", { name: "快捷键", exact: true }).waitFor();
        await page.keyboard.press("Escape");
        const launcher = page.getByRole("button", { name: "与导演对话", exact: true });
        await launcher.tap();
        await page.locator('#canvas-director-dialog[aria-hidden="false"]').waitFor();
        await page.locator('#canvas-director-dialog').getByRole("button", { name: /收起|关闭/ }).first().tap();
        await page.locator('#canvas-director-dialog[aria-hidden="true"]').waitFor({ state: "attached" });
        await page.getByRole("button", { name: "打开画布菜单" }).tap();
        await page.getByText("返回制作首页", { exact: true }).tap();
        await page.getByRole("button", { name: "展开画布", exact: true }).tap();
        await canvas.locator('[data-node-id="note"]').waitFor();
    }
}, { director: true, hasTouch: true, viewport: { width: 390, height: 840 } });
