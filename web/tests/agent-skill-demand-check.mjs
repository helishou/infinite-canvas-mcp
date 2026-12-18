import assert from "node:assert/strict";
import { chromium } from "playwright";

// The fixture replaces fetch and EventSource before importing the real panel. Deny API traffic at the browser boundary too.
const web = new URL(process.env.CANVAS_TEST_WEB || "http://127.0.0.1:3001");
const browser = await chromium.launch({ headless: true, ...(process.env.CANVAS_TEST_CHROMIUM ? { executablePath: process.env.CANVAS_TEST_CHROMIUM } : {}) });
try {
    const page = await browser.newPage();
    const leaked = [];
    await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin === web.origin && route.request().method() === "GET"
            && !/^\/(agent|api|events|health|settings|config|canvas)(\/|$)/.test(url.pathname)) return route.continue();
        leaked.push(url.pathname);
        return route.abort();
    });
    await page.goto(new URL("/tests/agent-auto-connect.html?studio", web).href);
    const stats = page.getByTestId("connection-state");
    const read = async () => JSON.parse(await stats.innerText());
    const waitCount = count => page.waitForFunction(count => JSON.parse(document.querySelector('[data-testid=connection-state]').textContent).skillRequests.length >= count, count);
    await page.waitForFunction(() => JSON.parse(document.querySelector('[data-testid=connection-state]')?.textContent || "{}").connected);
    assert.deepEqual((await read()).skillRequests, [], "silent connection must not enumerate provider skills");

    await page.getByRole("button", {name: "Notify skills changed"}).click();
    await page.getByRole("button", {name: "Open sidebar"}).click();
    const skills = page.getByRole("tab", {name: /技能|Skills/i});
    await skills.waitFor();
    assert.deepEqual((await read()).skillRequests, [], "closed updates or opening the ordinary chat must not enumerate skills");
    await skills.click();
    await waitCount(1);
    assert.deepEqual((await read()).skillRequests, [true], "the picker must honor the deferred forced refresh once");
    await page.getByRole("button", {name: /重新读取 Skill|Reload Skills/i}).click();
    await waitCount(2);
    await page.getByRole("button", {name: "Close sidebar"}).click();
    await page.getByRole("button", {name: "Notify skills changed"}).click();
    const final = await read();
    assert.deepEqual(final.skillRequests, [true, true]);
    assert.equal(final.connected, true);
    assert.deepEqual(leaked, []);
    console.log("PASS: hidden connect / invalidation → 0 requests; visible skills + explicit reload → 2; closed invalidation → 0; SSE remains connected");
} finally {
    await browser.close();
}
