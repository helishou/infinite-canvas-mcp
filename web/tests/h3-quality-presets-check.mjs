import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import path from "node:path";

const server = process.env.CANVAS_TEST_URL ? undefined : await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { entries: ["tests/h3-quality-presets.html"], include: ["lucide-react", "@noble/hashes/sha256", "@noble/hashes/utils"] },
});
let browser;
try {
    await server?.listen();
    const origin = process.env.CANVAS_TEST_URL || "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CANVAS_CHROMIUM || process.env.CHROMIUM_PATH });
    // Allow an isolated cold Vite server to optimize the plugin dependencies.
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const buttons = value => page.getByRole("button", { name: value + "p", exact: true });
    const precise = page.locator(".nfh3-video-precise summary");
    const state = () => page.getByTestId("state-evidence").textContent().then(JSON.parse);
    const go = scenario => page.goto(origin + "/tests/h3-quality-presets.html?scenario=" + scenario);

    await go("dynamic");
    await precise.waitFor({ timeout: 5000 });
    assert.equal(await buttons(1080).count(), 1, "1080p must be a preset, not just the custom field");
    assert.equal(await buttons(1080).getAttribute("aria-pressed"), "true");
    assert.match(await precise.textContent(), /1944×1080/);
    await buttons(900).click();
    assert.match(await precise.textContent(), /1620×900/);
    assert.equal(await buttons(900).getAttribute("aria-pressed"), "true");
    assert.equal(Object.values((await state()).segments[1].selectedVideoModelFieldValues)[0].width, 720);
    await page.reload();
    await buttons(900).waitFor();
    assert.equal(await buttons(900).getAttribute("aria-pressed"), "true");
    await page.getByRole("button", { name: "Select B", exact: true }).click();
    await buttons(1080).click();
    assert.match(await precise.textContent(), /1080×1920/);
    await page.locator(".nfh3-settings-scope-control button").nth(1).click();
    await buttons(900).click();
    const [a, b] = (await state()).segments;
    // The marker records a deliberate preset choice so submission cannot reuse a stale workflow size.
    assert.deepEqual(Object.values(a.selectedVideoModelFieldValues)[0], { width: 900, height: 1600, seed: 1, __canvasH3ExplicitSize: true });
    assert.deepEqual(Object.values(b.selectedVideoModelFieldValues)[0], { width: 900, height: 1600, seed: 99, __canvasH3ExplicitSize: true });
    assert.deepEqual(b.selectedVideoModelFieldValues.archivedModel, { seed: 66 });

    await go("fallback");
    await buttons(900).click();
    assert.match(await precise.textContent(), /1600×896/);
    assert.equal(await buttons(900).getAttribute("aria-pressed"), "true");
    await buttons(1080).click();
    assert.match(await precise.textContent(), /1920×1088/);
    assert.equal(await buttons(1080).getAttribute("aria-pressed"), "true");
    await page.reload();
    await buttons(1080).waitFor();
    assert.equal(await buttons(1080).getAttribute("aria-pressed"), "true");

    await go("remote");
    await page.getByRole("button", { name: "Select B", exact: true }).click();
    await buttons(720).waitFor();
    assert.equal(await buttons(720).isEnabled(), true);
    assert.equal(await buttons(900).isEnabled(), false);
    assert.equal(await buttons(1080).isEnabled(), false);

    await go("enum");
    await page.locator('[data-control="模型分辨率"]').waitFor();
    assert.equal(await buttons(1080).count(), 0);
    assert.deepEqual(errors, []);
    console.log("PASS: H3 quality presets, exact dimensions, reload, Clip scopes, alignment, remote limits and enum-only models");
} finally { await browser?.close(); await server?.close(); }
