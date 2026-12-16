import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";

const project = {
    id: "overlay-test-main", title: "浏览器返回", revision: 1,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    viewport: { x: 0, y: 0, k: 1 }, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines",
    nodes: [{ id: "note", title: "备注", type: "text", position: { x: 20, y: 170 }, width: 200, height: 110, metadata: { content: "备注" } }],
};

// Browser history on a touch viewport (not an Android hardware-button test).
await checkCanvasSurface(project, async ({ page, canvas, theme }) => {
    page.setDefaultTimeout(4000);
    const button = name => page.getByRole("button", { name, exact: true });
    const historyState = () => page.evaluate(() => [location.href, history.state?.idx, history.state?.key, history.length]);
    const initial = await historyState();
    const chrome = await page.context().newCDPSession(page);
    const { entries, currentIndex } = await chrome.send("Page.getNavigationHistory");
    const browserBack = () => chrome.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id });
    const back = async locator => {
        await browserBack();
        await locator.waitFor({ state: "hidden" });
        assert.deepEqual(await historyState(), initial, "Back navigated away from the editor or created duplicate entries");
    };
    const canvasLayer = page.locator("[data-workbench-canvas]");
    const openMenu = button("打开画布菜单");
    await openMenu.tap();
    await page.getByText("返回制作首页", { exact: true }).tap();
    await canvasLayer.waitFor({ state: "hidden" });
    const draft = page.getByLabel("制作草稿");
    await draft.fill("未保存的制作草稿");
    await button("展开画布").tap();
    await canvas.locator('[data-node-id="note"]').waitFor();
    assert.deepEqual(await historyState(), initial);

    await button("快捷键").tap();
    const modal = page.getByRole("dialog", { name: "快捷键", exact: true });
    await modal.waitFor();
    await back(modal);
    assert.ok(await canvasLayer.isVisible());

    await button("画布外观").tap();
    const popover = page.locator(".ant-popover:visible").first();
    await popover.waitFor();
    await back(popover);
    assert.ok(await canvasLayer.isVisible());

    await openMenu.tap();
    const menu = page.getByText("返回制作首页", { exact: true });
    await menu.waitFor();
    await back(menu);
    assert.ok(await canvasLayer.isVisible(), "Back collapsed the canvas instead of closing its menu");

    const note = canvas.locator('[data-node-id="note"]').first();
    const panel = canvas.locator("[data-canvas-node-panel]").first();
    const more = button("全部节点操作");
    const finder = page.getByTestId("canvas-node-finder");
    const find = page.getByTestId("canvas-node-finder-trigger");
    const selectedNote = canvas.locator('[data-node-id="note"][data-touch-resize="true"]');
    const findNote = async () => {
        await find.tap();
        await finder.getByRole("textbox").fill("备注");
        await finder.getByTestId("canvas-node-finder-hit").tap();
        await finder.waitFor({ state: "hidden" });
    };
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await find.tap();
        await finder.waitFor();
        await back(finder);
        assert.ok(await canvasLayer.isVisible(), "Back must dismiss Find before the canvas");
        await findNote();
        assert.deepEqual(await historyState(), initial, "Find left the workbench or added a history entry");
        await selectedNote.waitFor();
        await back(canvasLayer);
        assert.equal(await draft.inputValue(), "未保存的制作草稿");
        await button("展开画布").tap();
        await note.waitFor();
        console.log("PASS", theme, viewport.width, "Find: cancel, select, Back to preserved workbench draft");

        for (const [trigger, label] of [["添加", "文本"], ["画布操作", "清空画布"]]) {
            await button(trigger).tap();
            const item = page.getByRole("menuitem", { name: label, exact: true });
            await item.waitFor();
            await back(item);
            assert.ok(await canvasLayer.isVisible(), `Back collapsed the canvas under ${trigger}`);
        }
        await note.tap();
        await panel.waitFor();
        await more.tap();
        const actions = page.locator(".canvas-node-actions-menu").getByRole("menu");
        await actions.waitFor();
        await back(actions);
        assert.equal(await more.getAttribute("aria-expanded"), "false");
        assert.ok(await panel.isVisible(), "Closing More must not also close the node editor");
        await back(panel);
        assert.ok(await canvasLayer.isVisible(), "Closing the node editor must not also collapse the canvas");
        assert.equal(await canvas.locator(".node-element").count(), 1);
        console.log("PASS", theme, viewport.width, "Back: Add, canvas actions, More, anchored node editor");
    }

    // Following a menu action should leave only its confirmation on the stack.
    await button("画布操作").tap();
    await page.getByRole("menuitem", { name: "清空画布" }).tap();
    const clear = page.getByRole("dialog", { name: "清空画布？" });
    await clear.waitFor();
    await back(clear);
    assert.ok(await note.isVisible(), "Back must cancel Clear without losing the node");
    assert.ok(await page.getByRole("menuitem", { name: "清空画布" }).isHidden());

    await button("与导演对话").tap();
    const director = page.locator('#canvas-director-dialog[aria-hidden="false"]');
    await director.waitFor();
    await back(director);
    await page.keyboard.press("Escape");
    assert.ok(await canvasLayer.isVisible(), "Escape must not collapse the canvas");
    await back(canvasLayer);
    assert.equal(await draft.inputValue(), "未保存的制作草稿");
    // Exercise the native close signal independently from browser-history traversal.
    await page.evaluate(() => {
        if (!window.CloseWatcher) return;
        window.CloseWatcher = class extends window.CloseWatcher {
            constructor() { super(); window.requestFixtureClose = () => this.requestClose(); }
        };
    });
    await button("展开画布").tap();
    await canvasLayer.waitFor();
    const nativeClose = await page.evaluate(() => Boolean(window.CloseWatcher));
    if (nativeClose) {
        await button("添加").tap();
        const create = page.locator(".canvas-create-menu");
        await create.waitFor();
        await page.evaluate(() => window.requestFixtureClose());
        await create.waitFor({ state: "hidden" });
        assert.ok(await canvasLayer.isVisible(), "Native close must dismiss Add before the canvas");
        await page.evaluate(() => window.requestFixtureClose());
        await canvasLayer.waitFor({ state: "hidden" });
    } else await back(canvasLayer);
    assert.deepEqual(await historyState(), initial);

    await page.goBack();
    await page.getByRole("link", { name: "打开制作台" }).waitFor();
    assert.equal((await historyState())[1], initial[1] - 1);
    await page.goForward();
    await button("打开画布").waitFor();
    assert.deepEqual(await historyState(), initial);
    await button("切换到下一集画布").tap();
    await canvasLayer.waitFor();
    const nextEpisode = await historyState();
    assert.equal(new URL(nextEpisode[0]).searchParams.get("episodeId"), "second");
    assert.equal(nextEpisode[1], initial[1] + 1);
    await page.evaluate(() => history.back());
    await canvasLayer.waitFor({ state: "hidden" });
    assert.deepEqual(await historyState(), nextEpisode, "Back should collapse the new episode canvas first");
    await page.goBack();
    assert.equal(page.url(), initial[0], "the next Back should select the previous episode");
    await page.getByRole("link", { name: "项目列表" }).tap();
    await page.getByText("所有项目").waitFor();
    await page.goBack();
    await button("打开画布").tap();
    await canvasLayer.waitFor();
    await page.goForward(); // Unmount a still-open canvas. Forward must not dismiss it as Back.
    await page.getByText("所有项目").waitFor();
    await page.goBack();
    await button("打开画布").waitFor();
    assert.equal(page.url(), initial[0], "a stale close handler swallowed Back after unmount");
    console.log("PASS", theme, "Back: modal, popover, menu, director, canvas, episode switch, prior route; forward retained; CloseWatcher:", nativeClose);

    await page.goForward();
    await page.getByRole("link", { name: "独立画布" }).tap();
    await note.waitFor();
    assert.ok((await canvas.boundingBox()).height > 500, "Standalone canvas needs a real viewport");
    const standalone = await historyState();
    await findNote();
    await selectedNote.waitFor();
    assert.equal(page.url(), standalone[0] + "?nodeId=note");
    assert.equal((await historyState())[1], standalone[1] + 1);
    await page.goBack();
    assert.equal(page.url(), standalone[0]);
    console.log("PASS", theme, "Standalone Find: deep link and Back");
}, { director: true, hasTouch: true, isMobile: true, browserHistory: true, viewport: { width: 390, height: 844 } });
