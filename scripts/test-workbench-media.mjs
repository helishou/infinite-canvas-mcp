import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chromium } from "playwright";

// Use an independent browser context against the running Vite dev server, with fixture-only API/media.
const web = process.env.CANVAS_TEST_WEB || "http://127.0.0.1:3001";
const requireBackend = createRequire(new URL("../backend/package.json", import.meta.url));
const sharp = requireBackend("sharp");
const image = await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#789abc" } }).png().toBuffer();
const thumbnail = await sharp(image).resize({ width: 768 }).webp().toBuffer();
const portrait = await sharp(image).rotate(90).resize({ width: 768 }).webp().toBuffer();
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
    await context.addInitScript(() => {
        localStorage.setItem("backend-url", "http://127.0.0.1:17370");
        localStorage.setItem("backend-token", "fixture");
    });
    const page = await context.newPage();
    await page.mouse.move(900, 700);
    await page.route("http://127.0.0.1:17370/**", (route) => route.fulfill({ json: { ok: true, projects: [], folders: [] } }));
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let thumbnailRequests = 0, originalRequests = 0, videoRequests = 0, posterRequests = 0;
    const fallbacks = [];
    const summaries = [];
    const coverRequests = { fast: 0, slow: 0 };
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    await page.route("**/generation-logs?**", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        const id = query.get("projectId");
        summaries.push(query.get("summary"));
        coverRequests[id]++;
        if (id === "slow") await slow;
        await route.fulfill({ json: { logs: [{ id, projectId: id, status: "success", createdAt: "2026-01-01", outputs: [{ storageKey: `image:${id}` }] }] } });
    });
    await page.route("**/media/**", async (route) => {
        const url = new URL(route.request().url());
        const key = decodeURIComponent(url.pathname.split("/").at(-1));
        const width = url.searchParams.get("w");
        const poster = url.searchParams.get("poster");
        if (key === "image:large") {
            if (width === "768") {
                thumbnailRequests++;
                return route.fulfill({ contentType: "image/webp", body: thumbnail });
            }
            originalRequests++;
            return route.fulfill({ contentType: "image/png", body: image });
        }
        if (key === "image:portrait" && width) return route.fulfill({ contentType: "image/webp", body: portrait });
        if (key === "image:fallback" && !width) {
            fallbacks.push("image");
            return route.fulfill({ contentType: "image/png", body: image });
        }
        if (key === "video:unavailable" && !poster) fallbacks.push("video");
        if (key === "video:offscreen") {
            if (poster === "1") {
                posterRequests++;
                return route.fulfill({ contentType: "image/webp", body: thumbnail });
            }
            videoRequests++;
        }
        return route.fulfill({ status: 404 });
    });
    await page.goto(`${web}/tests/workbench-media.html`);
    await page.waitForFunction(() => JSON.parse(document.querySelector('[data-testid="covers"]').textContent)[0]?.storageKey === "image:fast");
    assert.equal(JSON.parse(await page.getByTestId("covers").textContent())[1], null, "Fast cover renders while slow request is pending");
    releaseSlow();
    await page.waitForFunction(() => JSON.parse(document.querySelector('[data-testid="covers"]').textContent)[1]?.storageKey === "image:slow");
    assert.deepEqual(coverRequests, { fast: 1, slow: 1 }, "StrictMode shares cover requests");
    assert.deepEqual(summaries, ["true", "true"], "Cover lookups skip full params and references");
    await page.getByRole("button", { name: "Toggle covers" }).click();
    await page.getByRole("button", { name: "Toggle covers" }).click();
    await page.getByTestId("covers").waitFor();
    assert.deepEqual(coverRequests, { fast: 1, slow: 1 }, "Returning to cards reuses the existing query cache");
    await page.waitForFunction(() => document.querySelector('[data-testid="image"] img')?.src.startsWith("blob:") && document.querySelector('[data-testid="image"] img')?.naturalWidth === 768);
    const dimensions = await page.getByTestId("image").locator("img").evaluate((img) => ({ width: img.naturalWidth, height: img.naturalHeight }));
    assert.deepEqual(dimensions, { width: 768, height: 432 });
    await page.waitForFunction(() => document.querySelector('[data-testid="missing"]').textContent.includes("Missing"));
    await page.waitForFunction(() => document.querySelector('[data-testid="portrait"] img')?.naturalHeight === 768);
    await page.waitForFunction(() => document.querySelector('[data-testid="fallback"] img')?.naturalWidth === 1600);
    await page.waitForFunction(() => document.querySelector('[data-testid="poster-fallback"]').textContent.includes("Unavailable"));
    assert.deepEqual(fallbacks.sort(), ["image", "video"], "Failed thumbnail/poster keeps original media fallback");
    assert.equal(await page.getByTestId("duplicate").locator("img").getAttribute("src"), await page.getByTestId("image").locator("img").getAttribute("src"));
    assert.equal(thumbnailRequests, 1, "StrictMode + two cards share one thumbnail");
    assert.equal(originalRequests, 0, "Cold card never fetches the original");
    assert.equal(posterRequests + videoRequests, 0, "Offscreen videos do not download posters or metadata");
    const beforeReload = originalRequests;
    await page.reload();
    await page.waitForFunction(() => document.querySelector('[data-testid="image"] img')?.src.startsWith("blob:") && document.querySelector('[data-testid="image"] img')?.naturalWidth === 768);
    assert.equal(originalRequests, beforeReload, "Reload uses IndexedDB thumbnail without downloading original");
    assert.equal(thumbnailRequests, 1, "Reload needs no thumbnail network read either");
    await page.getByRole("button", { name: "Toggle original" }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="image"] img')?.naturalWidth === 1600);
    assert.equal(originalRequests, 1);
    assert.ok((await page.getByTestId("image").locator("img").getAttribute("src")).includes("/media/"), "Explicit preview uses original media URL");
    await page.getByTestId("offscreen").scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('[data-testid="offscreen"] img')?.naturalWidth === 768);
    assert.equal(posterRequests, 1, "A visible resting video uses just the poster");
    assert.equal(videoRequests, 0);
    assert.equal(await page.getByTestId("offscreen").locator("video").getAttribute("src"), null, "No stream URL for resting cards");
    await page.getByTestId("offscreen").locator("video").hover();
    await page.waitForFunction(() => document.querySelector('[data-testid="offscreen"]').textContent.includes("Video"));
    assert.ok(videoRequests > 0, "Hover starts video playback");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, thumbnail: dimensions, reloadOriginalRequests: 0, coverRequests, thumbnailRequests, posterRequests, videoRequests }));
} finally {
    await browser.close();
}
