import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The fixture replaces fetch and EventSource before importing the real panel. Deny API traffic at the browser boundary too.
const cacheDir = mkdtempSync(path.join(tmpdir(), "studio-skill-demand-vite-"));
let server, browser;
try {
    if (!process.env.CANVAS_TEST_WEB) {
        server = await createServer({
            root: path.resolve(import.meta.dirname, ".."), cacheDir,
            server: { host: "127.0.0.1", port: 0, hmr: false },
            optimizeDeps: { entries: ["tests/agent-auto-connect.html"] },
        });
        await server.listen();
    }
    const web = new URL(process.env.CANVAS_TEST_WEB || `http://127.0.0.1:${server.httpServer.address().port}`);
    browser = await chromium.launch({ headless: true, ...(process.env.CANVAS_TEST_CHROMIUM ? { executablePath: process.env.CANVAS_TEST_CHROMIUM } : {}) });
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
    await skills.hover();
    const tabHint = page.getByRole("tooltip").filter({hasText: /^(技能|Skills)$/i});
    await tabHint.waitFor({state: "visible"});
    await skills.click();
    await waitCount(1);
    assert.deepEqual((await read()).skillRequests, [true], "the picker must honor the deferred forced refresh once");
    await page.getByRole("button", {name: /重新读取 Skill|Reload Skills/i}).click();
    await waitCount(2);
    await tabHint.waitFor({state: "hidden"});
    await page.getByRole("button", {name: "Close sidebar"}).click();
    await page.getByRole("button", {name: "Notify skills changed"}).click();
    const final = await read();
    assert.deepEqual(final.skillRequests, [true, true]);
    assert.equal(final.connected, true);
    assert.deepEqual(leaked, []);
    console.log("PASS: hidden connect / invalidation → 0 requests; visible skills + explicit reload → 2; closed invalidation → 0; SSE remains connected");
} finally {
    await browser?.close();
    await server?.close();
    rmSync(cacheDir, { recursive: true, force: true });
}
