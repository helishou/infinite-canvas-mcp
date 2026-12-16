import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Mount the real standalone workbench and global navigation. Only the service data is mocked.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { entries: ["tests/clip-generation-preparation.html"], include: ["dayjs", "zustand/react/shallow"] },
});
let browser;
try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    for (const [width, height, theme, lang] of [[320, 568, "dark", "zh-CN"], [390, 844, "light", "en-US"], [1440, 900, "light", "zh-CN"]]) {
        const phone = width < 768;
        const page = await browser.newPage({ viewport: { width, height }, hasTouch: phone, isMobile: phone, locale: lang });
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.routeWebSocket("**/*", socket => socket.close());
        await page.route("**/*", route => {
            const url = new URL(route.request().url());
            return url.origin === origin && route.request().method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)
                ? route.continue() : route.abort();
        });
        const l = selector => page.locator(selector).first();
        const activate = locator => phone ? locator.tap() : locator.click();
        const assertFit = async selector => {
            const clipped = await page.locator(selector).evaluateAll(nodes => nodes.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth - el.clientWidth]));
            assert.deepEqual(clipped, [], `overflow on ${page.viewportSize().width}px: ${JSON.stringify(clipped)}`);
        };
        const navigate = async (workspace, label) => {
            if (phone) await activate(l("[data-production-mobile-navigation] button"));
            const nav = phone ? "[data-production-hierarchy]" : "[data-production-horizontal-navigation]";
            await activate(l(nav).getByRole("button", { name: label, exact: true }));
            await l(`[data-director-panel="${workspace}"]`).waitFor();
            if (phone) await l(nav).waitFor({ state: "hidden" }); // the drawer restores focus after its closing animation
            await assertFit("[data-production-workspace-content], [data-production-mobile-navigation] button");
            assert.equal(await l("[data-production-workspace-content]").evaluate(el => el.scrollTop), 0, "New workspace opens at the top");
        };
        const snap = async name => {
            if (process.env.SCREEN_DIR) await page.screenshot({ path: path.join(process.env.SCREEN_DIR, `${name}-${width}.png`), animations: "disabled" });
        };
        await page.goto(`${origin}/tests/clip-generation-preparation.html?workspace=shots&theme=${theme}&lang=${lang}${phone ? "&browserHistory" : ""}`);
        if (phone) await page.getByRole("link", { name: "打开制作台" }).tap();
        const back = async locator => {
            const before = page.url();
            await page.evaluate(() => history.back());
            await locator.waitFor({ state: "hidden" });
            assert.equal(page.url(), before, "Back must dismiss the foreground layer before changing route");
        };
        await l("[data-clip-track]").waitFor();
        page.setDefaultTimeout(5500);
        await snap("shots");
        assert.equal(await page.evaluate(() => innerWidth), width);
        const en = lang === "en-US";
        const settings = l("[data-workspace-header]").getByRole("button", { name: en ? "Settings & Preferences" : "配置与偏好", exact: true });
        assert.ok(await settings.isVisible(), "Global configuration action must be visible");
        assert.equal(await page.locator("[data-testid=workspace-view-switcher] button:visible").count(), 2);
        const blocked = await page.locator("[data-workspace-header] button:visible, [data-workspace-header] a:visible, [data-testid=workspace-view-switcher] button").evaluateAll(nodes => nodes.filter(el => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return !el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }).map(el => el.getAttribute("aria-label") || el.textContent));
        assert.deepEqual(blocked, []);
        await assertFit("[data-clip-track], .storyboard-clip-group, .storyboard-clip-heading, .storyboard-boundary");
        assert.equal(await l(".storyboard-clip-tools").locator("button").count(), 4);
        if (!phone) {
            const grip = l("[data-clip-boundary-grip]");
            await grip.scrollIntoViewIfNeeded();
            const box = await grip.boundingBox();
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await page.mouse.move(box.x + box.width / 2, box.y - 70, { steps: 3 });
            await l("[data-clip-boundary-guide]").waitFor();
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.up();
        }
        await activate(l("[data-track-shot=S1]"));
        await snap("editor");
        await assertFit(".shot-editor-heading, .shot-editor-heading [role=tablist], [data-subject-editor]");
        const tabs = l(".shot-editor-heading [role=tablist]");
        await activate(tabs.getByRole("tab").last());
        await l(".storyboard-context").waitFor();
        await activate(tabs.getByRole("tab").first());
        if (phone) {
            const title = l(".shot-editor-fields input");
            const original = await title.inputValue();
            await title.fill("未保存的分镜");
            await back(l(".storyboard-mobile-actions"));
            await activate(l("[data-track-shot=S1]"));
            assert.equal(await title.inputValue(), "未保存的分镜");
            await title.fill(original);
            await activate(l(".storyboard-mobile-actions button"));
            await activate(l("[data-production-mobile-navigation] button"));
            const drawer = l(".ant-drawer-open");
            await drawer.waitFor();
            const settingsLabel = en ? "Production settings & history" : "制作设置与历史";
            assert.equal(await drawer.getByText(settingsLabel, { exact: true }).count(), 1, "Do not repeat the only action as a section title");
            assert.ok(await drawer.getByRole("button", { name: settingsLabel, exact: true }).isVisible());
            await back(drawer);
        }
        assert.equal(await l("[data-track-shot=S1]").getAttribute("aria-pressed"), "true");

        await navigate("clips", en ? "Clip grouping" : "Clip 组合");
        await snap("clips");
        await assertFit(".clip-batch-actions, .storyboard-clip-group, .clip-source-fields, .clip-sheet-actions, .clip-requirement-item");
        assert.ok(await page.locator(".clip-requirement-item .clip-requirement-item").count());
        const minWidth = await page.locator(".clip-requirement-item").evaluateAll(nodes => Math.min(...nodes.map(el => el.clientWidth)));
        assert.ok(minWidth >= 160, `nested fields collapsed to ${minWidth}px`);
        await activate(l(".clip-content-toolbar > button"));
        await l(".clip-narrative textarea").fill("临时修改");
        await activate(l(".clip-content-actions button:last-child"));
        assert.match(await l(".clip-narrative").innerText(), /目送灯火/);

        await l("[data-production-workspace-content]").evaluate(el => { el.scrollTop = 430; });
        await navigate("continuity", en ? "Continuity" : "连续性");
        await snap("continuity");
        await activate(l("[data-continuity-row-add]"));
        const inline = l("[data-continuity-inline-editor]");
        await inline.waitFor();
        await snap("popover");
        const rect = await inline.boundingBox();
        assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height, JSON.stringify(rect));
        if (phone) {
            await inline.locator("textarea:visible").first().fill("未保存的原因");
            await inline.locator(".ant-select").first().tap();
            const options = l(".ant-select-dropdown:visible");
            await options.waitFor();
            await back(options);
            assert.ok(await inline.isVisible(), "Back closed the editor behind its open selector");
            await back(inline);
            const inspector = l(".continuity-live-inspector");
            assert.equal(await inspector.locator("textarea:visible").first().inputValue(), "未保存的原因");
            await page.evaluate(() => history.back());
            const leaveAlert = l("[data-continuity-workspace] .ant-alert-warning");
            await leaveAlert.waitFor();
            await activate(leaveAlert.locator("button").first());
            await activate(inspector.locator("footer button").last());
        } else {
            await activate(inline.locator("footer button").last());
            await activate(inline.locator("header button").last());
        }
        await inline.waitFor({ state: "hidden" });

        await navigate("production", en ? "Generate & deliver" : "生成与交付");
        await snap("delivery");
        await activate(l("[data-production-section-navigation] button:last-child"));
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-production-section")), "delivery");

        const overview = en ? "Overview" : "概览";
        await navigate("overview", overview);
        await snap("overview");
        if (phone) {
            // Also check the narrowest layout with the longer English actions.
            if (en) await page.setViewportSize({ width: 320, height: 568 });
            const trigger = l("[data-production-mobile-navigation] button");
            assert.equal(await trigger.innerText(), overview);
            assert.match(await trigger.getAttribute("aria-label"), en ? /Open production navigation/ : /打开制作导航/);
            const title = l("[data-production-overview] h2");
            assert.ok(await title.evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1), "The short task heading must fit one line");
        }
        const media = l("[data-overview-media-summary]");
        await activate(media.locator("summary"));
        await assertFit("[data-production-workspace-content], [data-overview-media-summary]");
        const preview = media.locator("[data-director-preview] nav button").nth(1);
        await activate(preview);
        assert.equal(await preview.getAttribute("aria-pressed"), "true");
        await activate(media.getByRole("button", { name: en ? "Edit manually" : "手工编辑当前内容", exact: true }).first());
        await l('[data-track-shot="S2"][aria-pressed="true"]').waitFor({ state: "attached" });
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => window.__preparationEvents || []), []);
        await page.close();
        console.log(`PASS ${width}×${height} ${theme} ${lang}`);
    }
} finally {
    await browser?.close();
    await server.close();
}
