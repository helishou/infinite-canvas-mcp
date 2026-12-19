import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
try {
    const page = await browser.newPage();
    await page.goto(`${process.env.CANVAS_TEST_URL || "http://localhost:3001"}/tests/agent-rules.html`);
    await page.waitForFunction(() => window.ruleFixture?.ready());
    const row = (title) => page.getByRole("row").filter({ hasText: title });
    await page.evaluate(() => window.ruleFixture.save("轮末提炼候选 A"));
    await row("轮末提炼候选 A").getByRole("button", { name: "采纳" }).waitFor();
    assert.match(await row("轮末提炼候选 A").innerText(), /待复核/);
    await page.evaluate(() => window.ruleFixture.reconnect());
    await page.evaluate(() => window.ruleFixture.missWhileOffline("离线期间候选 B"));
    assert.equal(await row("离线期间候选 B").count(), 0);
    await page.evaluate(() => window.ruleFixture.connect());
    await row("离线期间候选 B").getByRole("button", { name: "采纳" }).waitFor();
    console.log("PASS: Rules refreshes after an Agent event and catches up on reconnect; candidates still need review.");
} finally {
    await browser.close();
}
