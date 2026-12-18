import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// From web/: node tests/continuity-workbench-check.mjs. CANVAS_TEST_URL
// reuses a running Vite server; otherwise serve only the isolated fixture here.
const server = process.env.CANVAS_TEST_URL ? undefined : await createServer({
    root: join(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { entries: ["tests/continuity-workbench.html"] },
});
let browser;
try {
    await server?.listen();
    const base = process.env.CANVAS_TEST_URL || "http://127.0.0.1:" + server.httpServer.address().port;
    const executablePath = process.env.CHROMIUM_PATH;
    browser = await chromium.launch({
        headless: true, executablePath,
        channel: !executablePath && process.platform === "win32" ? "msedge" : undefined,
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(60000);
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://127.0.0.1:17370/**", route => route.fulfill({ status: 503, json: { ok: false } }));
    const url = `${base}/tests/continuity-workbench.html`;
    await page.goto(url);
    const grid = page.locator("[data-continuity-timeline]");
    await grid.waitFor();
    assert.equal(errors.length, 0, `page errors: ${errors.join(" | ")}`);
    assert.match(await grid.innerText(), /抓握状态/);

    const inline = page.locator("[data-continuity-inline-editor]");
    const inspector = grid.locator(".continuity-live-inspector");
    const cell = grid.locator('[data-continuity-track="F_GRIP:SH01"]');
    const label = grid.locator(".continuity-cell-change");
    const save = page.locator("[data-continuity-save-action]");
    const output = page.getByTestId("continuity-ledger");
    const before = "尚未抓住顺子的手臂", after = "左手握住顺子的右上臂", released = "已松开顺子的手臂";
    const readLedger = async () => JSON.parse(await output.textContent());
    const saveOnce = async count => {
        await save.click();
        await page.locator('[data-testid="continuity-ledger"][data-saves="' + count + '"]').waitFor({ state: "attached" });
        return readLedger();
    };
    const choose = async (name, text) => {
        const picker = inspector.locator('.ant-select:has([aria-label="' + name + '"])');
        await picker.click();
        const list = await picker.getByRole("combobox").getAttribute("aria-controls");
        assert.ok(list);
        await page.locator(".ant-select-dropdown").filter({ has: page.locator('[id="' + list + '"]') })
            .locator(".ant-select-item-option").filter({ hasText: text }).click();
    };
    const assertShotOnly = async () => {
        assert.equal(await grid.locator("[data-continuity-frame-slider], .continuity-axis, .continuity-event-pin").count(), 0);
        assert.doesNotMatch(await grid.innerText(), /镜内第|按帧微调|发生时刻/);
    };
    await label.click();
    assert.match(await inspector.innerText(), /尚未抓住顺子的手臂.*→.*左手握住顺子的右上臂/);
    assert.equal(await inspector.locator('[aria-label="变化后"]').count(), 0);
    await inspector.getByRole("button", { name: "编辑此事件" }).click();
    assert.match(await inspector.innerText(), /变化前/);
    assert.match(await inspector.locator('.ant-select:has([aria-label="变化后"])').innerText(), new RegExp(after));
    assert.equal(await inline.count(), 0);
    await assertShotOnly();
    const screenshotDir = process.env.CONTINUITY_SCREENSHOTS;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, "ledger-shot-pc-light.png"), animations: "disabled" });
    await choose("变化后", released);
    assert.equal(await save.count(), 1);
    assert.equal(await inspector.locator("footer [data-continuity-save-action]").count(), 1);
    assert.equal(await page.locator(".continuity-view-tools [data-continuity-save-action]").count(), 0);
    const edited = await saveOnce(1);
    assert.equal(edited.events[0].local_frame, 24, "editing a state preserves the existing event anchor");
    assert.equal(edited.events[0].after, "released");
    await grid.locator('[data-continuity-add="F_GRIP:SH01"]').click();
    await assertShotOnly();
    await choose("变化后", after);
    await inspector.getByRole("button", { name: "确认这次变化" }).click();
    await grid.locator("[data-continuity-event]").nth(1).waitFor().catch(async error => {
        throw new Error(await page.locator("body").innerText(), { cause: error });
    });
    assert.equal(await save.evaluate(el => document.activeElement === el), true, "confirming moves focus to the inspector save");
    const appended = await saveOnce(2);
    assert.deepEqual(appended.events[0], edited.events[0]);
    assert.equal(appended.events.length, 2);
    assert.equal(appended.events[1].shot_id, "SH01");
    assert.ok(appended.events[1].local_frame > 24);
    assert.equal(appended.events[1].before, "released");
    await grid.locator('[data-continuity-event="' + appended.events[1].id + '"]').click();
    await inspector.locator("[data-continuity-event-actions]").click();
    await page.locator(".ant-popover:visible").getByRole("button", { name: /^删\s*除$/ }).click();
    const modal = page.locator(".ant-modal-confirm");
    await modal.waitFor();
    assert.match(await modal.innerText(), /翠子伸手抓住顺子/);
    assert.doesNotMatch(await modal.innerText(), /镜内第/);
    await modal.getByRole("button", { name: /删\s*除/ }).click();
    await modal.waitFor({ state: "hidden" });
    assert.equal(await label.count(), 1);
    await page.getByRole("button", { name: "撤销最近一次删除" }).click();
    assert.equal(await label.count(), 2);
    // If the last visible change is deleted, a Changes filter hides the grid
    // but must not hide the only save action for the pending deletion.
    await page.goto(url);
    await grid.getByRole("button", { name: "只看变化", exact: true }).click();
    await label.click();
    await inspector.locator("[data-continuity-event-actions]").click();
    await page.locator(".ant-popover:visible").getByRole("button", { name: /^删\s*除$/ }).click();
    await modal.getByRole("button", { name: /删\s*除/ }).click();
    const empty = grid.locator("[data-continuity-shot-empty]");
    await empty.locator("[data-continuity-save-action]").waitFor();
    assert.equal(await save.count(), 1);
    assert.deepEqual((await saveOnce(1)).events, []);
    await page.goto(url + "?scenario=first-change");
    const firstChangeSubject = grid.locator(".continuity-subject-toggle");
    await firstChangeSubject.waitFor();
    if (await firstChangeSubject.getAttribute("aria-expanded") === "false") await firstChangeSubject.click();
    const absent = grid.locator('[data-continuity-empty="F_GRIP:SH02"]');
    assert.equal(await absent.innerText(), "");
    assert.equal(await absent.locator("button").count(), 0);
    await cell.click();
    await inspector.locator("[data-continuity-add-here]").click();
    await choose("变化后", after);
    assert.equal(await inspector.getByRole("button", { name: "确认这次变化" }).isDisabled(), true);
    await choose("初始状态", before);
    await inspector.getByRole("button", { name: "取消新增" }).click();
    assert.deepEqual((await readLedger()).initial, []);
    assert.equal(await save.count(), 0);
    await grid.locator('[data-continuity-shot-id="SH02"]').click();
    await grid.getByText("未选中出镜状态", { exact: true }).waitFor();
    await page.goto(url + "?scenario=empty-ledger");
    assert.equal(await grid.locator("[data-continuity-shot-id]").count(), 4);
    const missing = grid.locator('[data-continuity-absent="SUB_CUI:SH02"]');
    assert.equal(await missing.innerText(), "");
    assert.equal(await missing.locator("button").count(), 0);
    const registration = grid.locator('[data-continuity-register="SUB_CUI:SH03"]');
    await registration.click();
    const observation = inspector.locator("[data-continuity-observation]");
    await observation.getByRole("textbox", { name: "跟踪项" }).fill("衣装");
    await observation.getByRole("textbox", { name: "本镜确认的状态" }).fill("素白");
    await inspector.getByRole("button", { name: "取消新增" }).click();
    await observation.waitFor({ state: "hidden" });
    assert.deepEqual((await readLedger()).facts, []);
    assert.equal(await save.count(), 0);
    await registration.click();
    await observation.getByRole("textbox", { name: "跟踪项" }).fill("衣装");
    await observation.getByRole("textbox", { name: "本镜确认的状态" }).fill("素白");
    await inspector.getByRole("button", { name: "确认这次变化" }).click();
    const firstSaved = await saveOnce(1);
    const firstId = firstSaved.facts[0].id;
    assert.equal(firstSaved.facts[0].object_id, "C_CUI");
    assert.deepEqual(firstSaved.initial, [{ timeline_id: "T", fact_id: firstId, value: "unknown" }]);
    assert.equal(firstSaved.events[0].shot_id, "SH03");
    assert.equal(firstSaved.events[0].before, "unknown");
    assert.equal(firstSaved.events[0].after, "素白");
    assert.deepEqual(firstSaved.requirements[0].event_ids, [firstSaved.events[0].id]);
    assert.match(await grid.locator(`[data-continuity-track="${firstId}:SH01"]`).innerText(), /尚未确认/);
    assert.match(await grid.locator(`[data-continuity-track="${firstId}:SH04"]`).innerText(), /素白/);
    await page.goto(url + "?scenario=empty-ledger&readonly");
    await grid.locator('[data-continuity-shot-id="SH03"]').waitFor();
    assert.equal(await grid.locator("[data-continuity-register]").count(), 0);
    await page.goto(url + "?scenario=appearances");
    const appearanceNav = inspector.getByRole("navigation", { name: "同一状态的出镜镜头" });
    const previousAppearance = appearanceNav.getByRole("button", { name: "上次出镜" });
    const nextAppearance = appearanceNav.getByRole("button", { name: "下次出镜" });
    const gridScroll = grid.locator(".continuity-grid-scroll");
    assert.equal(await previousAppearance.isDisabled(), true);
    await nextAppearance.click();
    await inspector.getByText("翠子在远处再次出镜", { exact: true }).waitFor();
    assert.equal(await nextAppearance.isDisabled(), true);
    assert.ok(await gridScroll.evaluate(el => el.scrollLeft > 0), "reveal the far shot inside the grid");
    assert.equal(await save.count(), 0, "appearance navigation must not edit the ledger");
    await previousAppearance.click();
    assert.equal(await gridScroll.evaluate(el => el.scrollLeft), 0);
    await grid.getByRole("button", { name: /定位变化/ }).click();
    assert.deepEqual(await page.locator("[data-continuity-index-event]").evaluateAll(
        items => items.map(item => item.getAttribute("data-continuity-index-event"))
    ), ["EV_GRIP", "EV_RELEASE"], "sort by shot before using a shot-local frame");
    // The same events have a searchable, accessible index, independent of grid scroll.
    for (const [width, dark] of [[1440, false], [1024, true], [390, true], [320, false]]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(url + (dark ? "?dark" : ""));
        const changeIndex = grid.getByRole("button", { name: width > 720 ? /定位变化/ : /变化索引/ });
        await changeIndex.click();
        const search = page.getByRole("textbox", { name: "搜索镜头、主体、状态或原因" });
        const item = page.locator('[data-continuity-index-event="EV_GRIP"]');
        await search.fill("不匹配");
        await page.getByText("没有匹配的变化", { exact: true }).waitFor();
        assert.equal(await item.count(), 0);
        await search.fill("左手");
        assert.match(await item.innerText(), /翠子伸手抓住顺子[\s\S]*抓握状态/);
        if (width > 720) await assertShotOnly();
        const screenshotDir = process.env.CONTINUITY_SCREENSHOTS;
        if (screenshotDir) {
            await mkdir(screenshotDir, { recursive: true });
            await page.screenshot({ path: join(screenshotDir, `ledger-index-${width}.png`) });
        }
        await item.click();
        if (width <= 720) {
        await inline.waitFor();
        const drawer = page.locator(".continuity-editor-drawer").getByRole("dialog");
        await drawer.waitFor();
        await page.waitForFunction(() => !document.querySelector(".continuity-editor-drawer")?.getAnimations({ subtree: true }).some(a => a.playState === "running"));
        assert.equal(await drawer.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.width <= window.innerWidth && rect.left >= 0;
        }), true);
        if (screenshotDir && width === 390) await page.screenshot({ path: join(screenshotDir, "ledger-editor-390.png") });
        if (width <= 720) {
            assert.equal(await drawer.evaluate(el => el.getBoundingClientRect().height < window.innerHeight), true);
            await page.evaluate(() => { history.pushState({ continuityTest: true }, ""); history.back(); });
        }
        await inline.waitFor({ state: "hidden" });
        await item.and(page.locator(":focus")).waitFor();
        } else {
            assert.equal(await inline.count(), 0);
            assert.match(await inspector.innerText(), /尚未抓住顺子的手臂 → 左手握住顺子的右上臂/);
            await assertShotOnly();
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        assert.equal(await page.getByTestId("continuity-ledger").getAttribute("data-saves"), "0");
        if (width <= 720) {
            await grid.getByRole("button", { name: "状态轨道" }).click();
            await grid.getByRole("button", { name: "新增状态项" }).click();
            const stateForm = page.locator('[data-continuity-form-group="facts"]');
            await stateForm.waitFor();
            await stateForm.locator(":focus").waitFor({ state: "attached" });
        } else {
            assert.equal(await grid.getByRole("button", { name: "新增状态项" }).count(), 0);
            await grid.locator('[data-continuity-register="SUB_CUI:SH01"]').click();
            await inspector.locator("[data-continuity-observation]").waitFor();
        }
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "?english&dark&readonly");
    const mobileLabel = grid.locator(".continuity-event-label");
    await mobileLabel.waitFor();
    assert.equal(await grid.locator("[data-continuity-add]").count(), 0);
    await mobileLabel.click();
    await inline.waitFor();
    assert.equal(await inline.locator("[data-continuity-frame-slider]").isDisabled(), true);
    assert.equal(await inline.getByRole("button", { name: "Remove" }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.goto(url + "?legacy");
    await page.getByText(/升级后重新提交/).waitFor();
    assert.equal(await grid.count(), 0);
    assert.equal(await save.count(), 0);
    assert.deepEqual(errors, []);
    console.log("PASS: desktop shot-only editing at 1024/1440, append with original anchor preserved, delete/undo, empty shot, accessible change index, and mobile drawer regression at 320/390.");
} finally {
    await browser?.close();
    await server?.close();
}
