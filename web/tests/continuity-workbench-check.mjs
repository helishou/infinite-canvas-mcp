import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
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
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://127.0.0.1:17370/**", route => route.fulfill({ status: 503, json: { ok: false } }));
    const url = `${base}/tests/continuity-workbench.html`;
    await page.goto(url);
    const grid = page.locator("[data-continuity-timeline]");
    await grid.waitFor();
    assert.equal(errors.length, 0, `page errors: ${errors.join(" | ")}`);
    assert.match(await grid.innerText(), /抓握状态/);

    const inline = page.locator("[data-continuity-inline-editor]");
    const transition = grid.locator(".continuity-event-label .continuity-transition > span");
    const parts = await transition.evaluateAll(items => items.map(item => ({
        text: item.innerText.trim(), clipped: item.scrollHeight > item.clientHeight + 1 || item.scrollWidth > item.clientWidth + 1,
    })));
    assert.deepEqual(parts, [
        { text: "尚未抓住顺子的手臂", clipped: false },
        { text: "→ 左手握住顺子的右上臂", clipped: false },
    ]);

    // Hold the opening motion halfway so a real field interaction reliably
    // precedes afterOpenChange, regardless of browser or CI speed.
    const hold = await page.addStyleTag({ content: ".continuity-inline-popover { animation-play-state: paused !important }" });
    const trigger = grid.locator(".continuity-event-label");
    await trigger.press("Enter");
    await inline.and(page.locator(":focus")).waitFor();
    const opening = await page.waitForFunction(() => document.querySelector(".continuity-inline-popover")?.getAnimations().find(a => a.playState === "paused"));
    await opening.evaluate(a => { a.currentTime = a.effect.getComputedTiming().duration / 2; });
    const field = inline.getByRole("combobox", { name: "变化后" });
    await field.click();
    await field.and(page.locator('[aria-expanded="true"]:focus')).waitFor();
    await hold.evaluate(style => style.remove());
    await page.waitForFunction(() => document.querySelector(".continuity-inline-popover")?.getAnimations().length === 0);
    await page.locator(".ant-select-dropdown .ant-select-item-option").filter({ hasText: "左手握住顺子的右上臂" }).click();
    await field.and(page.locator('[aria-expanded="false"]:focus')).waitFor();
    await page.keyboard.press("Escape");
    await trigger.and(page.locator(":focus")).waitFor();

    // Row-level add: reachable without hunting for the right Shot cell, and it
    // announces the exact Shot/frame it will use.
    const rowAdd = grid.locator("[data-continuity-row-add]").first();
    await rowAdd.waitFor();
    assert.equal(await rowAdd.isDisabled(), false);
    assert.match(String(await rowAdd.getAttribute("title")), /翠子伸手抓住顺子/);
    await rowAdd.click();
    await inline.waitFor();
    // The form leads with the state, reads the position as seconds, and keeps
    // the derived before-state visible above it.
    assert.match(await inline.innerText(), /变化前[\s\S]*尚未抓住顺子的手臂[\s\S]*变化后/);
    assert.match(await inline.innerText(), /发生时刻[\s\S]*第 0\.0 秒 · 镜内第 0 \/ 96 帧/);
    // The status line explains what is still missing instead of echoing the placeholder.
    assert.match(await inline.locator("footer").innerText(), /还没选变化后的状态/);
    assert.equal(await inline.locator("[data-continuity-frame-slider]").isVisible(), true);
    const order = await inline.evaluate(element => {
        const text = element.textContent || "";
        return [text.indexOf("变化后"), text.indexOf("发生时刻"), text.indexOf("变化原因"), text.indexOf("剧本依据")];
    });
    assert.ok(order.every(index => index >= 0) && order.every((index, i) => i === 0 || index > order[i - 1]), `field order is ${order}`);

    // The state picker accepts typed input: an unseen name is offered as a new
    // state value, which joins the fact enum so the ledger validator keeps
    // accepting the event.
    const afterSelect = inline.locator('.ant-select:has([aria-label="变化后"])');
    const fresh = "整队完毕重新列阵";
    await afterSelect.click();
    await inline.locator('input[aria-label="变化后"]').fill(fresh);
    const addOption = page.locator("[data-continuity-add-value-option]");
    await addOption.waitFor();
    assert.match(await addOption.innerText(), new RegExp(fresh));
    await addOption.click();
    await page.waitForFunction(text => document.querySelector("[data-continuity-inline-editor]")?.textContent?.includes(text), fresh);
    await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option", { hasText: fresh }).first().waitFor();
    await page.keyboard.press("Escape");
    assert.match(await afterSelect.innerText(), new RegExp(fresh));

    // The reason is optional metadata now, so an empty one never blocks the change.
    assert.match(await inline.innerText(), /变化原因 · 可不填/);
    assert.equal(await inline.getByRole("button", { name: "确认这次变化" }).isDisabled(), false);

    // The added value carries the description the save contract requires, so the
    // ledger can actually be written.
    await page.getByRole("button", { name: "取消新增" }).click();
    await inline.getByRole("button", { name: /关闭就地编辑/ }).click();
    await inline.waitFor({ state: "hidden" });
    await rowAdd.and(page.locator(":focus")).waitFor();
    await page.locator("[data-continuity-save-action]").click();
    await page.waitForFunction(
        text => (document.querySelector('[data-testid="continuity-ledger"]')?.textContent || "").includes(text),
        `"${fresh}":"${fresh}"`,
    );
    const savedLedger = JSON.parse(await page.locator('[data-testid="continuity-ledger"]').textContent());
    assert.deepEqual(savedLedger.facts[0].value_descriptions[fresh], fresh);
    assert.equal(savedLedger.facts[0].allowed_values.includes(fresh), true, "the saved ledger keeps the new state");

    // Per-cell add is always visible and larger than before.
    const cellAdd = grid.locator("[data-continuity-add]").first();
    await cellAdd.waitFor();
    const box = await cellAdd.boundingBox();
    assert.ok(box && box.width >= 24 && box.height >= 24, `cell add hit area is ${JSON.stringify(box)}`);

    // Inspector add opens the same form in the panel instead of the small popover.
    const inspector = page.locator(".continuity-live-inspector");
    const inspectorAdd = inspector.locator("[data-continuity-add-here]");
    await inspectorAdd.waitFor();
    await inspectorAdd.click();
    await inspector.locator("[data-continuity-frame-slider]").waitFor();
    assert.equal(await inline.isVisible(), false, "the inspector add must not open the on-canvas popover");
    await inspector.getByRole("button", { name: "取消新增" }).click();

    // Editing no longer depends on an 18px pin: the inspector lists the Shot's changes.
    const changes = inspector.locator(".continuity-shot-changes");
    await changes.waitFor();
    assert.match(await changes.innerText(), /本镜变化（1）/);
    assert.match(await changes.innerText(), /尚未抓住顺子的手臂 → 左手握住顺子的右上臂/);
    await changes.locator(".continuity-change-row").first().click();
    const pair = inspector.locator(".continuity-before-after");
    await pair.waitFor();
    assert.match(await pair.innerText(), /变化前[\s\S]*尚未抓住顺子的手臂/);
    // The after-state is edited once, in the picker, so it is not echoed twice.
    assert.doesNotMatch(await pair.innerText(), /左手握住顺子的右上臂/);
    assert.match(await inspector.locator('.ant-select:has([aria-label="变化后"])').innerText(), /左手握住顺子的右上臂/);
    assert.equal(await inline.isVisible(), false, "inspector editing must not steal the canvas popover");
    assert.match(await inspector.innerText(), /原文[\s\S]*翠子抓住顺子的手臂/);

    assert.equal(errors.length, 0, `page errors: ${errors.join(" | ")}`);
    const images = join(tmpdir(), "canvas-continuity-workbench");
    await mkdir(images, { recursive: true });
    await page.screenshot({ path: join(images, "workbench-light.png"), animations: "disabled" });
    // First event on a new fact: no inferred baseline and no partial ledger
    // writes, including when the form is abandoned after both picks.
    await page.goto(url + "?scenario=first-change");
    await grid.locator(".continuity-subject-toggle").click();
    const first = grid.locator('[data-continuity-track="F_GRIP:SH01"]');
    const absent = grid.locator('[data-continuity-empty="F_GRIP:SH02"]');
    const reentry = grid.locator('[data-continuity-track="F_GRIP:SH03"]');
    const firstAdd = grid.locator('[data-continuity-add="F_GRIP:SH01"]');
    const apply = inline.getByRole("button", { name: "确认这次变化" });
    const save = page.locator("[data-continuity-save-action]");
    const output = page.getByTestId("continuity-ledger");
    const readLedger = async () => JSON.parse(await output.textContent());
    const choose = async (name, text) => {
        const picker = inline.locator('.ant-select:has([aria-label="' + name + '"])');
        await picker.click();
        // Both state pickers share the same values. Ant keeps the previous
        // dropdown mounted while it fades out, so follow the active list ID.
        const list = await picker.getByRole("combobox").getAttribute("aria-controls");
        assert.ok(list);
        const dropdown = page.locator(".ant-select-dropdown").filter({ has: page.locator('[id="' + list + '"]') });
        await dropdown.locator(".ant-select-item-option").filter({ hasText: text }).click();
    };
    const saveOnce = async count => {
        await save.click();
        await page.locator('[data-testid="continuity-ledger"][data-saves="' + count + '"]').waitFor({ state: "attached" });
        assert.equal(await save.count(), 0);
        return readLedger();
    };
    const before = "尚未抓住顺子的手臂", after = "左手握住顺子的右上臂", released = "已松开顺子的手臂";
    const assertAbsent = async () => {
        assert.equal(await absent.count(), 1);
        assert.equal(await absent.locator("button, .continuity-state-line").count(), 0);
        assert.equal(await absent.innerText(), "");
    };
    await firstAdd.click();
    await assertAbsent();
    await choose("变化后", after);
    assert.equal(await apply.isDisabled(), true, "missing initial must not be guessed");
    await choose("初始状态", before);
    assert.equal(await apply.isEnabled(), true);
    await inline.getByRole("button", { name: "取消新增" }).click();
    assert.equal(await save.count(), 0, "cancelling must not leave a pending initial");
    assert.equal(await output.getAttribute("data-saves"), "0");
    assert.deepEqual((await readLedger()).initial, []);
    await inline.getByRole("button", { name: /关闭就地编辑/ }).click();
    const rect = await first.boundingBox();
    await first.click({ position: { x: Math.ceil(rect.width * 36 / 96), y: 17 } });
    await inline.locator("[data-continuity-add-here]").click();
    await choose("初始状态", before);
    await choose("变化后", after);
    await apply.click();
    const label = grid.locator(".continuity-event-label");
    await label.waitFor();
    assert.equal(await output.getAttribute("data-saves"), "0", "confirmation updates only the shared draft");
    assert.equal(await save.count(), 1);
    await inline.getByRole("button", { name: /关闭就地编辑/ }).click();
    const created = await saveOnce(1);
    assert.deepEqual(created.initial, [{ timeline_id: "T", fact_id: "F_GRIP", value: "not_holding" }]);
    assert.equal(created.events.length, 1);
    const event = created.events[0];
    assert.equal(event.shot_id, "SH01");
    assert.equal(event.local_frame, 36);
    assert.equal(event.before, "not_holding");
    assert.equal(event.after, "holding");
    assert.deepEqual(created.requirements[0].event_ids, [event.id]);
    assert.deepEqual(created.coverage[0].event_ids, [event.id]);
    assert.equal(await reentry.innerText(), after);
    await assertAbsent();
    const pin = grid.locator("[data-continuity-event]");
    const checkFrame = async frame => {
        const box = await pin.boundingBox(), track = await first.boundingBox();
        assert.ok(Math.abs(box.x + box.width / 2 - track.x - track.width * frame / 96) < 1);
        assert.match(await label.innerText(), new RegExp("第 " + frame + " 帧"));
    };
    await checkFrame(36);
    await label.click();
    await choose("变化后", released);
    await inline.locator("[data-continuity-frame-slider]").press("ArrowRight");
    await checkFrame(37);
    await inline.getByRole("button", { name: /关闭就地编辑/ }).click();
    const updated = await saveOnce(2);
    assert.deepEqual(updated.events, [{ ...event, local_frame: 37, after: "released" }]);
    assert.deepEqual(updated.coverage, created.coverage);
    assert.equal(await reentry.innerText(), released);
    await assertAbsent();
    const remove = async () => {
        await label.click();
        await inline.getByRole("button", { name: "删除", exact: true }).click();
        const modal = page.locator(".ant-modal-confirm");
        await modal.waitFor();
        assert.match(await modal.innerText(), /翠子伸手抓住顺子[\s\S]*镜内第 37 帧[\s\S]*已松开顺子的手臂/);
        await modal.getByRole("button", { name: /删\s*除/ }).click();
        await modal.waitFor({ state: "hidden" });
        assert.equal(await label.count(), 0);
        assert.equal(await reentry.innerText(), before);
    };
    await remove();
    await page.getByRole("button", { name: "撤销最近一次删除" }).click();
    await checkFrame(37);
    assert.equal(await save.count(), 0);
    await remove();
    const deleted = await saveOnce(3);
    assert.deepEqual(deleted.initial, created.initial);
    for (const key of ["events", "requirements", "coverage"]) assert.deepEqual(deleted[key], []);
    await assertAbsent();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "?english&dark&readonly");
    await label.waitFor();
    assert.equal(await grid.locator("[data-continuity-add]").count(), 0);
    await label.click();
    await inline.waitFor();
    assert.equal(await inline.locator("[data-continuity-frame-slider]").isDisabled(), true);
    assert.equal(await inline.getByRole("button", { name: "Remove" }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.goto(url + "?legacy");
    await page.getByText(/升级后重新提交/).waitFor();
    assert.equal(await grid.count(), 0);
    assert.equal(await save.count(), 0);
    assert.deepEqual(errors, []);
    console.log("PASS: first-change cancellation and explicit initial, in-cell create/read/edit/delete/undo, exact frames, absence and reentry, read-only mobile and legacy upgrade notice.");
} finally {
    await browser?.close();
    await server?.close();
}
