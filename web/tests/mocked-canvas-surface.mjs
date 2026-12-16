import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = path.resolve(import.meta.dirname, "..");

// Real CanvasSurface + StrictMode, isolated service traffic and a fresh profile per theme.
export async function checkCanvasSurface(project, verify, { director = false, viewport = { width: 1440, height: 960 }, hasTouch = false, isMobile = false, browserHistory = false, initScript, fakeClock = false, routeBackend, standalone = false, productionBackend = false } = {}) {
    const server = await createServer({
        root,
        server: { port: 0, host: "127.0.0.1", hmr: false },
        optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/workbench-canvas-fixture.html"] },
    });
    let browser;
    try {
        await server.listen();
        const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
        browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
        const colors = new Set();
        for (const theme of ["light", "dark"]) {
            const page = await browser.newPage({ viewport, hasTouch, isMobile });
            // Pending native timers cannot be cancelled after Playwright replaces
            // the clock (e.g. Ant Design's button animation cleanup deadline).
            if (fakeClock) await page.clock.install();
            if (initScript) await page.addInitScript(initScript);
            const errors = [], writes = [];
            page.on("pageerror", error => errors.push(error.stack || error.message));
            await page.addInitScript(theme => {
                localStorage.setItem("infinite-canvas:theme_store", JSON.stringify({ state: { theme }, version: 0 }));
                localStorage.setItem("backend-url", "http://127.0.0.1:17370");
            }, theme);
            await page.routeWebSocket("**/*", ws => {
                if (ws.url().startsWith(origin.replace("http:", "ws:") + "/?")) ws.connectToServer();
                else ws.close();
            });
            await page.route("**/*", async route => {
                const request = route.request(), url = new URL(request.url());
                if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
                if (routeBackend && await routeBackend(route, project, theme)) return;
                const json = { ok: true, defaults: {}, moves: [], categories: [], assets: [], projects: [], folders: [], tasks: [], operations: [], suggestions: [], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
                if (url.pathname === "/canvas/projects/overlay-test-main") json.project = project;
                if (url.pathname.endsWith("/production-context")) json.context = { role: "ordinary", canvasId: project.id };
                if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.push(url.pathname);
                return route.fulfill({ json });
            });
            const url = new URL("/tests/workbench-canvas-fixture.html", origin);
            if (director) url.searchParams.set("director", "");
            if (browserHistory || standalone) url.searchParams.set("browserHistory", "");
            if (productionBackend) url.searchParams.set("productionBackend", "");
            const canvas = page.locator("[data-canvas-project-id]");
            const reopen = async () => {
                await page.goto(url.href);
                if (browserHistory || standalone) {
                    const link = page.getByRole("link", { name: "打开制作台" });
                    if (productionBackend || standalone) await link.click();
                    else await link.tap();
                }
                if (standalone) {
                    await page.getByRole("link", { name: "项目列表" }).click();
                    await page.getByRole("link", { name: "独立画布" }).click();
                } else await page.getByRole("button", { name: "打开画布", exact: true }).click();
                await canvas.locator("[data-node-id]").first().waitFor();
            };
            await reopen();
            colors.add(await canvas.evaluate(el => getComputedStyle(el).backgroundColor));
            await verify({ page, canvas, theme, writes, reopen });
            assert.deepEqual(errors, [], `${theme} canvas page errors:\n${errors.join('\n')}`);
            await page.close();
        }
        assert.equal(colors.size, 2, "the canvas must use a distinct color in each theme");
    } finally {
        await browser?.close();
        await server.close();
    }
}
