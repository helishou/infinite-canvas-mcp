import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
    for (const scenario of ["normal", "manual"]) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
        const page = await context.newPage(), errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(`${process.env.CANVAS_TEST_URL || "http://localhost:3001"}/tests/clip-generation-preparation.html?case=${scenario}`);
        const generate = page.locator('[data-shot-clip-actions="C1"] button').last();
        await generate.waitFor();
        assert.match(await page.locator('[data-subject-shot-editor="S1"]').innerText(), /在这里用中文核对/);
        assert.equal(await page.getByText("等待翻译", { exact: true }).count(), 0);
        await generate.click();
        await page.waitForFunction(() => window.__preparationEvents?.some(event => event.run));
        const events = await page.evaluate(() => window.__preparationEvents || []);
        const runs = events.filter(event => event.run), translations = events.filter(event => event.translation), writes = events.filter(event => event.ops);
        // 编译产物直写：生成前不翻译、不写回，运行直接使用当前 Clip 正文（编译产物或人工正文）。
        assert.equal(translations.length, 0, "generation must not auto-translate");
        assert.equal(writes.length, 0, "generation must not write back a translation");
        assert.equal(runs.length, 1);
        assert.deepEqual(runs[0].run.targets, ["segment:C1"]);
        if (scenario === "manual") assert.equal(runs[0].prompt, "My hand-edited prompt");
        else assert.match(runs[0].prompt, /孩子在窗边观察/);
        assert.deepEqual(errors, []);
        await context.close();
        console.log(`PASS: ${scenario}`);
    }
} finally { await browser.close(); }
