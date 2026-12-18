import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";
import path from "node:path";

// Run after the Web build. Only static files may leave Playwright's isolated
// profile; every business request is handled here, including the engine link.
const server = await preview({ root: path.resolve(import.meta.dirname, ".."), preview: { host: "127.0.0.1", port: 0, proxy: {} } });
const origin = "http://127.0.0.1:" + server.httpServer.address().port;
const catalog = { name: "test-board", title: "测试分镜", tag: "drama", description: "模拟技能说明", source: "catalog", installed: false,
    sourceRef: "test", builtin: false, autoUpdate: false, installedAt: "", fileCount: 1, totalBytes: 64, version: "1", path: "", glyph: "测",
    added: false, liked: false, catalog: {
        id: "test", stage: "sample", group: "练习", tier: "test", slots: ["boardSplit"], defaultSlots: ["boardSplit"],
        author: "tester", license: "test", notice: "测试版权声明",
    },
};
const authored = { ...catalog, name: "test-user", title: "自建练习", catalog: undefined, installed: true, source: "markdown" };
const errors = [], writes = [];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 }, serviceWorkers: "block" });
    page.setDefaultTimeout(20000);
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && url.pathname === "/fixture-engine/models") return route.fulfill({ contentType: "text/plain", body: "Mock model list" });
        const staticFile = url.pathname.startsWith("/assets/") || ["document", "script", "stylesheet", "font", "image"].includes(request.resourceType());
        if (url.origin === origin && request.method() === "GET" && staticFile) return route.continue();
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.push(url.pathname);
        const json = {
            ok: true, config: {}, models: [], skills: [], defaults: {}, revision: "r1", data: [], rules: [], assets: [], projects: [], folders: [],
            operations: [], moves: [], categories: [], tasks: [], logs: [], profiles: [], presets: [], templates: [], versions: [], markers: [], items: [],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60000 },
        };
        if (url.pathname === "/api/engine/console") json.url = origin + "/fixture-engine/";
        if (url.pathname.endsWith("/agent/rules")) json.data = { version: 1, rules: [], autoLearn: false };
        if (url.pathname === "/api/skill-market/skills") json.data = [catalog, authored];
        if (url.pathname === "/api/skill-market/detail") json.data = { name: catalog.name, content: "---\nname: 测试分镜\n---\n# 说明\n测试版权声明\n", files: ["SKILL.md"], revision: "rev1" };
        if (url.pathname === "/api/skill-market/slot-map") json.data = { bundleId: "test", notice: "测试版权声明", slots: [{ key: "boardSplit", label: "模拟分镜", defaultSkill: catalog.name, skills: [catalog.name], installed: false }] };
        if (url.pathname === "/mcp/observability/report") json.report = {
            generatedAt: "2026-01-01T00:00:00Z", calls: { started: 0, completed: 0, succeeded: 0, failed: 0, incomplete: 0 }, sessions: { total: 0, maxCalls: 0, averageCalls: null }, recovery: { suggested: 0, followed: 0, succeeded: 0 },
            byTool: [], errors: [], failuresByTool: [], taskStatuses: [], taskOutcomesByTool: [], transitions: [], daily: [], dailyByTool: [], diagnostics: [],
        };
        return route.fulfill({ json });
    });
    const go = async route => {
        await page.goto(origin + route, { waitUntil: "domcontentloaded" });
        console.log("Opened", route);
    };
    const click = (role, name) => page.getByRole(role, { name, exact: true }).first().click();
    const id = key => page.getByTestId(key);

    await go("/skills");
    await id("market-skill-card").first().waitFor();
    assert.equal(await id("market-skill-card").count(), 2);
    await id("market-scope-created").click();
    assert.match(await id("market-scope-created").innerText(), /我创建的\s*1/);
    assert.deepEqual(await id("market-card-title").allTextContents(), [authored.title]);
    await id("market-scope-all").click();
    const card = page.locator('[data-skill="test-board"]');
    await card.getByTestId("market-card-install").waitFor();
    await card.getByTestId("market-card-detail").click();
    await id("market-detail-preview").getByText("测试版权声明").waitFor();
    await page.keyboard.press("Escape");
    await id("market-detail-preview").waitFor({ state: "hidden" });
    await id("market-view").getByText("创作环节映射").click();
    await id("market-slot-row").getByText(catalog.title).waitFor();
    console.log("PASS created skills, catalog detail and slots");

    await go("/projects");
    await click("button", "本机草稿");
    await page.getByText("本机未确认草稿", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });

    await go("/production");
    await click("button", "新建短剧");
    await page.waitForURL("**/drama-studio/new");
    await click("button", "没有文件？直接粘贴");
    const source = ["第一章 见面", "第二章 别离"].map(title => title + "\n" + "云漫过山峰，小船从桥下穿过。".repeat(30));
    await page.locator("[data-new-drama-hero] textarea:visible").fill(source.join("\n\n"));
    await page.locator("[data-new-drama-parse]").click();
    const chapters = page.locator("[data-new-drama-chapter-row]");
    await chapters.first().waitFor();
    assert.equal(await chapters.count(), 2);
    await page.locator("[data-new-drama-select-none]").click();
    assert.equal(await chapters.getByRole("checkbox", { checked: true }).count(), 0);
    await page.locator("[data-new-drama-select-all]").click();
    assert.equal(await chapters.getByRole("checkbox", { checked: true }).count(), 2);

    await go("/director?from=legacy#director");
    await page.waitForURL("**/drama-studio?from=legacy#director");
    await page.getByRole("button", { name: "新建短剧", exact: true }).waitFor();

    for (const [route, name] of [["/assets", "新增资产"], ["/prompts", "新增自定义提示词"]]) {
        await go(route);
        await click("button", name);
        await page.getByRole("dialog").first().waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").first().waitFor({ state: "hidden" });
    }

    await go("/rules");
    await page.getByText("待复核", { exact: true }).first().click();
    await page.locator(".ant-segmented-item-selected").getByText("待复核", { exact: true }).waitFor();

    await go("/config");
    await click("link", "本地使用统计");
    await page.waitForURL("**/analytics/local");
    await click("tab", "事件明细");
    await page.getByRole("tab", { name: "事件明细", selected: true }).waitFor();

    await go("/diagnostics/mcp");
    await click("tab", "工具与失败");
    await page.getByRole("tab", { name: "工具与失败", selected: true }).waitFor();

    await go("/workflows");
    await page.locator('a[href$="/fixture-engine/models"]').click();
    await page.getByText("Mock model list").waitFor();

    await go("/pelican-bike");
    await click("button", "开始骑行");
    await click("button", "暂停");
    await page.getByRole("button", { name: "继续", exact: true }).first().waitFor();

    await go("/nonexistent");
    await click("link", "返回首页");
    await id("home-workbench").waitFor();
    for (const mode of ["video", "text", "audio", "image"]) {
        const tab = id("creative-mode-" + mode);
        await tab.click();
        assert.equal(await tab.getAttribute("aria-selected"), "true");
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(writes.filter(path => path !== "/prompts/cache" && !path.startsWith("/canvas/draft-sessions/")), []);
    console.log("PASS project drafts, production and drama creation, director, assets, prompts, rules, settings, analytics, MCP, engine link, game, 404 and home tabs");
} finally {
    await browser.close();
    await server.close();
}
