import { chromium } from "playwright";
import assert from "node:assert/strict";
// Run against a development web server; all checks use synthetic input and stop before creating a project.
const web = process.env.CANVAS_TEST_WEB || "http://127.0.0.1:3001";
const browser = await chromium.launch({
    headless: true,
    ...(process.env.CANVAS_TEST_CHROMIUM ? { executablePath: process.env.CANVAS_TEST_CHROMIUM } : {}),
});
const stats = [];
const material = (title, body) => ({name: title + ".txt", mimeType: "text/plain", buffer: Buffer.from(
    "第一章 " + title + "一\n" + body.repeat(35) + "\n第二章 " + title + "二\n" + body.repeat(35)
)});
const oldMaterial = material("旧稿", "巡夜人经过庭院，推开木门。");
const newMaterial = material("新稿", "渔夫撑起船桨，沿着长河归家。");
async function testReplacement(page, isPhone) {
    const change = page.getByRole("button", {name: /^(换素材|Change material)$/i});
    const cancel = page.getByRole("button", {name: /取消换素材|Cancel and keep editing/i});
    const pick = file => page.locator('[data-new-drama-hero] input[type=file]').setInputFiles(file);
    const review = page.locator('[data-new-drama-disclosure=chapter-review]');
    const boxes = isPhone ? review.getByRole('checkbox') : page.locator('[data-new-drama-chapter-row] input[type=checkbox]');
    const openReview = async () => {
        await change.waitFor();
        if (await review.getAttribute("open") === null) await review.locator('summary').click();
    };

    // Same source: preserve deliberate exclusions. Cancelling: preserve both format and chapter choices.
    await change.click();
    await pick(oldMaterial);
    await openReview();
    await boxes.nth(0).uncheck();
    await change.click();
    await page.locator('[data-format=script]').click();
    await cancel.click();
    await openReview();
    assert.equal(await boxes.nth(0).isChecked(), false);
    await change.click();
    assert.equal(await page.locator('[data-format=novel]').getAttribute("aria-checked"), "true", "Cancelled replacement changed the accepted format");
    await pick(oldMaterial);
    await openReview();
    assert.equal(await boxes.nth(0).isChecked(), false, "Re-importing unchanged material reset chapter selection");

    // Different manuscript at the same chapter numbers: include its chapters; persist the accepted format.
    await change.click();
    await page.locator('[data-format=script]').click();
    await pick(newMaterial);
    await openReview();
    assert.equal(await boxes.count(), 2);
    assert.equal(await boxes.nth(0).isChecked(), true, "New manuscript inherited old chapter exclusions");
    assert.equal(await boxes.nth(1).isChecked(), true);
    await page.locator('[data-new-drama-save]').click();
    await page.getByText(/草稿已保存|Draft saved/i).waitFor();
    await page.reload();
    await openReview();
    assert.equal(await boxes.nth(0).isChecked(), true);
    assert.match(await page.locator('[data-new-drama-preview]').innerText(), /渔夫/);
    await change.click();
    assert.equal(await page.locator('[data-format=script]').getAttribute("aria-checked"), "true");
    await cancel.click();
}
try {
    for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]]) {
        const page = await browser.newPage({ viewport: { width, height }, hasTouch: name === "phone" });
        // Never reach a configured local backend, provider, or a live project.
        await page.route("**/*", route => {
            const request = route.request();
            const url = new URL(request.url());
            const localAsset = url.origin === new URL(web).origin && request.method() === "GET"
                && !/^\/(api|agent|media|events|health|settings)(?:\/|$)/.test(url.pathname);
            return localAsset ? route.continue() : route.fulfill({ json: { ok: true, channels: [], models: [], projects: [], tasks: [] } });
        });
        await page.addInitScript(theme => { localStorage.setItem("infinite-canvas:theme_store", JSON.stringify({ state: { theme }, version: 0 })); }, name === "phone" ? "dark" : "light");
        await page.goto(new URL("/drama-studio/new", web).href);
        await page.locator('[data-new-drama-hero]').waitFor({timeout:60000});
        await page.locator('input[type=file]').first().setInputFiles({name:"TwoChapters.txt",mimeType:"text/plain",buffer:Buffer.from("第一章 海风\n"+("角色站在窗边，伸手接住灯笼。".repeat(30))+"\n第二章 灯火\n"+("她推开房门，窗外的街道安静下来。".repeat(30)))});
        const advanced=page.locator('[data-new-drama-disclosure=advanced]');
        const optional=page.locator('[data-new-drama-disclosure=optional]');
        const chapters=page.locator('[data-new-drama-disclosure=chapter-review]');
        await advanced.waitFor();
        assert.equal(await advanced.getAttribute("open"),null);
        assert.equal(await optional.getAttribute("open"),null);
        assert.equal(await chapters.getAttribute("open"),null);
        const disclosure = chapters.locator("summary");
        const [header, icon] = await Promise.all([disclosure.boundingBox(), disclosure.locator("svg").boundingBox()]);
        assert.ok(header && icon && icon.x > header.x + header.width / 2, "Disclosure icon should stay on the right");
        assert.ok(Math.abs(header.y + header.height / 2 - icon.y - icon.height / 2) < 3, "Disclosure icon should be vertically aligned");
        assert.equal(await page.locator("main [data-format]").count(),0);
        assert.equal(await page.locator('[data-new-drama-section=media-mode]').isVisible(),true);
        const create=page.locator('[data-new-drama-create]');
        assert.equal(await create.isDisabled(),true);
        for(const sel of ["[data-visual-style-form]","[data-visual-style-theme]"]) await page.locator(sel).selectOption({index:1});
        assert.equal(await create.isEnabled(),true);
        await optional.locator('summary').click();
        await optional.locator('textarea').fill('一行测试简介');
        await optional.locator('summary').click();
        await optional.locator('summary').click();
        assert.equal(await optional.locator('textarea').inputValue(),'一行测试简介');
        await optional.locator('summary').click();
        await advanced.locator('summary').click();
        assert.equal(await page.locator('[data-new-drama-section=models]').isVisible(),true);
        await advanced.locator('summary').click();
        await chapters.locator('summary').click();
        if(name==="phone"){
          const boxes=chapters.getByRole('checkbox');
          assert.equal(await boxes.count(),2);
          await boxes.nth(0).uncheck();
          await boxes.nth(1).uncheck();
          assert.equal(await create.isDisabled(),true);
          await boxes.nth(0).check();
          assert.equal(await create.isEnabled(),true);
        }
        await chapters.locator('summary').click();
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        await page.locator("main").evaluate(el=>el.scrollTop=0);
        if (process.env.CANVAS_TEST_ARTIFACTS) await page.screenshot({ path: `${process.env.CANVAS_TEST_ARTIFACTS}/new-drama-${name}.png` });
        await testReplacement(page, name === "phone");
        stats.push(name);
        await page.close();
    }
    console.log("Browser checks passed: " + stats.join(", "));
} finally {
    await browser.close();
}
