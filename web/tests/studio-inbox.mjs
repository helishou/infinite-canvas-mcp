import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// via studio-refresh.mjs --inbox. Use the real Studio shell and API helpers.
export async function checkStudioInbox(page, origin, theme) {
    const episodes = [{ id: "ep0", canvasId: "canvas0", episodeNumber: 1, title: "第一集", fullPlot: "练习剧情" }];
    const jobs = ["script", "video"].map(stage => ({
        id: stage + "-1", stage, kind: stage, episodeId: "ep0", status: "failed", error: "模拟失败原因：" + stage,
    }));
    const moduleDelay = 2000;
    let deferredModuleCount = 0;
    let fixture = "failures";
    let finishNext;
    const holdNext = new Promise(resolve => { finishNext = resolve; });
    await page.route(/\/canvas\/folders(?:\?|$)/, route => route.fulfill({ json: {
        ok: true, folders: [{ id: "demo", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" },
            { id: "next", name: "下一个剧目", isDrama: true, createdAt: "2025-01-01" }],
    } }));
    let unrelatedRequests = 0;
    let finishUnrelated;
    const holdUnrelated = new Promise(resolve => { finishUnrelated = resolve; });
    await page.route(/\/canvas\/assets\?dramaId=demo(?:&|$)/, async route => {
        if (fixture !== "failures") { unrelatedRequests++; await holdUnrelated; }
        return route.fallback();
    });
    await page.route(/\/generation-logs\?dramaId=demo(?:&|$)/, route => fixture === "read-error"
        ? route.fulfill({ status: 503, json: { error: "fixture log read failed" } })
        : route.fallback());
    await page.route("**/studio-inbox-tab.tsx*", async route => {
        // Eager imports are part of the Studio bootstrap; the extra user's
        // cold-click delay applies only after the project is already shown.
        if (await page.evaluate(() => Boolean(window.inboxClickAt))) {
            deferredModuleCount++;
            await delay(moduleDelay);
        }
        return route.continue();
    });
    await page.route("**/drama/**", async route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === "/drama/projects/demo/episodes" || pathname === "/drama/projects/next/episodes") return route.fulfill({ json: {
            ok: true, episodes: pathname.includes("/next/") ? [] : episodes,
        } });
        if (pathname === "/drama/next/pipeline/status") {
            await holdNext;
            return route.fulfill({ json: { ok: true, jobs: [ { ...jobs[0], id: "next", episodeId: "next-episode", error: "新剧目失败" } ] } });
        }
        if (pathname === "/drama/demo/pipeline/status") return route.fulfill({ json: {
            ok: true, pipelineState: "running", jobs: fixture === "failures" ? jobs : [],
            jobCounts: { failed: fixture === "failures" ? 2 : 0, running: 0, queued: 0, succeeded: 0 },
        } });
        if (fixture !== "failures" && pathname === "/drama/episodes/ep0/production/batches") {
            unrelatedRequests++;
            await holdUnrelated;
        }
        return route.fallback();
    });
    await page.setViewportSize({ width: 1366, height: 840 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    const tab = page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: /^待处理\s*2$/ });
    await tab.waitFor();
    await page.locator("[data-studio-queue-bar]").waitFor();
    await page.evaluate(() => { window.inboxClickAt = performance.now(); });
    await tab.click();
    await page.getByText("模拟失败原因：script", { exact: true }).first().waitFor();
    await page.getByText("模拟失败原因：video", { exact: true }).first().waitFor();
    const elapsed = await page.evaluate(() => Math.round(performance.now() - window.inboxClickAt));
    console.log(JSON.stringify({ theme, moduleDelay, deferredModuleCount, clickToCardsMs: elapsed }));
    assert.equal(deferredModuleCount, 0, "opening the inbox has no extra module request");
    assert.equal(await page.locator("[data-studio-tab-chunk-loading]").count(), 0);
    await page.locator("[data-studio-inbox]").getByRole("button", { name: "全部重试", exact: true }).waitFor();
    const inbox = page.locator("[data-studio-inbox]");
    const requestedNext = page.waitForRequest(/\/drama\/next\/pipeline\/status(?:\?|$)/);
    await page.getByLabel("切换剧目").selectOption("next");
    try {
        await requestedNext;
        await inbox.getByText("正在加载待处理项…", { exact: true }).waitFor();
        assert.equal(await tab.count(), 0, "the new title must not inherit the prior drama's badge");
        assert.equal(await inbox.getByText(/模拟失败原因/).count(), 0);
        assert.equal(await inbox.getByText("一切顺利", { exact: true }).count(), 0, "a still-pending project isn't known empty");
    } finally {
        finishNext();
    }
    await inbox.getByText("新剧目失败", { exact: true }).first().waitFor();
    await page.getByLabel("切换剧目").selectOption("demo");
    await tab.waitFor();

    const openEmpty = async variant => {
        fixture = variant;
        await page.reload();
        await page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: "待处理", exact: true }).click();
    };
    try {
        await openEmpty("empty");
        await page.getByText("一切顺利", { exact: true }).waitFor({ timeout: 6000 });
        assert.ok(unrelatedRequests >= 2, "assets and batches are still held when the empty inbox is ready");
    } finally {
        finishUnrelated();
    }
    await openEmpty("read-error");
    await page.getByText("暂时无法确认待处理项", { exact: true }).waitFor();
    assert.equal(await page.getByText("一切顺利", { exact: true }).count(), 0);
    console.log("PASS: project switching isolates the badges and cards; slow unrelated reads and failed logs do not block the inbox");
}
