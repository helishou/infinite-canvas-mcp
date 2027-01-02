import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// From web/: node tests/studio-progress.mjs. The normal Studio component runs under StrictMode;
// every Backend request, including start/pause/resume, is intercepted before it can be sent.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || process.env.CANVAS_TEST_CHROMIUM });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [], writes = [], retries = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem("drama-studio:paused:demo", "1"));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());

    let state = "draft", jobs = [], rejectStart = true, unavailable = false;
    const initial = Promise.withResolvers(), start = Promise.withResolvers();
    await page.route("**/*", async route => {
        const req = route.request(), url = new URL(req.url()), pathname = url.pathname;
        if (url.origin === origin && req.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(pathname)) {
            return route.continue();
        }
        const json = {
            ok: true, projects: [], assets: [], tasks: [], versions: [], episodes: [], planDone: false,
            folders: [{ id: "demo", name: "古城夜雨", isDrama: true, createdAt: "2026-01-01" }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60000 },
        };
        if (!["GET", "HEAD", "OPTIONS"].includes(req.method()) && !pathname.startsWith("/canvas/draft-sessions/")) {
            writes.push(pathname);
        }
        if (pathname.endsWith("/planning/chapters")) json.chapters = [{ id: "c1", chapterIndex: 1, title: "第一章", chars: 785 }];
        if (pathname.endsWith("/pipeline/start")) {
            if (rejectStart) return route.fulfill({ status: 400, json: { ok: false, error: "缺少文本模型" } });
            await start.promise;
            state = "running";
            Object.assign(json, { status: state, dramaId: "demo", queued: 0 });
        }
        if (pathname.endsWith("/pipeline/pause")) { state = "paused"; jobs[0].status = "queued"; }
        if (pathname.endsWith("/pipeline/resume")) { state = "running"; jobs[0].status = "running"; }
        if (pathname.endsWith("/pipeline/retry-job")) {
            const payload = req.postDataJSON();
            retries.push(payload);
            assert.equal(payload.jobId, "b");
            jobs[0] = { id: "b", stage: "bible", status: "queued", waitReason: "等待后台调度" };
            Object.assign(json, { jobId: payload.jobId });
        }
        if (pathname === "/drama/demo/pipeline/status") {
            await initial.promise;
            if (unavailable) return route.fulfill({ status: 500, json: { ok: false, error: "暂不可用" } });
            Object.assign(json, {
                pipeline: state === "draft" ? null : { status: state, drama_id: "demo", review_mode: "auto", media_mode: "auto" },
                pipelineState: state, pause: { paused: state === "paused" }, jobs,
                jobCounts: Object.fromEntries(["running", "queued", "succeeded", "failed"].map(k => [k, jobs.filter(j => j.status === k).length])),
            });
        }
        return route.fulfill({ json });
    });
    const genesis = page.locator("[data-studio-genesis]");
    const heading = page.locator("[data-studio-genesis-heading]");
    const phase = key => page.locator('[data-studio-genesis-step="' + key + '"]');
    const button = name => page.getByRole("button", { name, exact: true });
    const queueToggle = page.locator("[data-studio-queue-toggle]");
    const capture = async name => {
        if (process.env.CANVAS_TEST_ARTIFACTS) await page.screenshot({ path: path.join(process.env.CANVAS_TEST_ARTIFACTS, "studio-" + name + ".png") });
    };
    async function expectState(expected, step, status) {
        await page.locator('[data-studio-genesis="' + expected + '"]').waitFor();
        assert.equal(await page.locator("[data-studio-capsule]").getAttribute("data-studio-capsule"), expected);
        assert.equal(await page.locator("[data-studio-genesis-orb]").count(), expected === "active" ? 1 : 0);
        if (step) assert.equal(await phase(step).getAttribute("data-step-state"), status);
        if (expected !== "active") assert.equal(await genesis.locator('[data-step-state="active"]').count(), 0);
    }

    // Enter the workbench itself. The series deep link opens the planning modal
    // over this surface and is not the entry point for production controls.
    const url = origin + "/tests/studio-refresh.html?dramaId=demo";
    const firstStatusRequest = page.waitForRequest(request => new URL(request.url()).pathname === "/drama/demo/pipeline/status");
    await Promise.all([page.goto(url), firstStatusRequest]);
    await expectState("checking");
    assert.equal(await button("开始制作").count(), 0);
    initial.resolve();
    await expectState("draft", "read", "done");
    assert.match(await heading.textContent(), /未开始/);
    assert.equal(await page.getByText(/正在分集/).count(), 0);
    assert.equal(await queueToggle.getAttribute("aria-expanded"), "false");
    await queueToggle.click();
    assert.equal(await queueToggle.getAttribute("aria-expanded"), "true");
    await page.getByText("还没有调度记录").waitFor();
    await capture("draft");

    await button("开始制作").click();
    await expectState("failed");
    assert.match(await genesis.textContent(), /缺少文本模型/);
    rejectStart = false;
    await button("开始制作").click();
    await expectState("submitting");
    assert.equal(await button("开始制作").isDisabled(), true);
    unavailable = true;
    start.resolve();
    await expectState("unavailable");
    assert.match(await genesis.textContent(), /已受理/);
    assert.equal(await button("开始制作").count(), 0);
    assert.equal(await page.getByText("还没有调度记录").count(), 0);
    unavailable = false;
    await button("刷新状态").click();
    await expectState("accepted", "bible", "idle");
    await capture("accepted");

    jobs = [{ id: "b", stage: "bible", status: "queued", waitReason: "等待账号空位" }];
    await button("刷新状态").click();
    await expectState("queued", "bible", "queued");
    assert.match(await genesis.textContent(), /等待账号空位/);
    jobs[0].status = "running";
    await expectState("active", "bible", "active");
    assert.equal(await page.getByText(/正在分集/).count(), 0);
    assert.match(await heading.textContent(), /正在建立作品圣经/);
    await capture("active");
    assert.equal(await button("重试当前步骤").count(), 0);
    jobs[0] = { id: "b", stage: "bible", status: "failed", error: "作品圣经 · 角色：等待文本模型响应超时", retryVersion: "b:v1" };
    await expectState("failed", "bible", "failed");
    assert.match(await genesis.textContent(), /角色：等待文本模型响应超时/);
    await button("重试当前步骤").click();
    await button("确认重试").click();
    await expectState("queued", "bible", "queued");
    assert.deepEqual(retries, [{ jobId: "b", retryVersion: "b:v1" }]);
    jobs[0].status = "running";
    await expectState("active", "bible", "active");

    await button("暂停").click();
    await expectState("paused", "bible", "paused");
    await page.locator("[data-studio-banner-resume]").click();
    await expectState("active", "bible", "active");
    jobs = [{ id: "b", stage: "bible", status: "succeeded" }, { id: "p", stage: "plan", status: "running" }];
    await page.getByText(/正在分集/).waitFor();
    await expectState("active", "adapt", "active");
    assert.equal(await phase("bible").getAttribute("data-step-state"), "done");
    jobs[1].status = "failed";
    jobs[1].error = "第 2 批规划失败";
    await expectState("failed", "adapt", "failed");
    assert.match(await genesis.textContent(), /第 2 批规划失败/);
    assert.equal(await page.getByText(/正在分集/).count(), 0);
    await capture("failed");

    jobs[1].status = "running";
    await expectState("active", "adapt", "active");
    unavailable = true;
    await expectState("unavailable", "adapt", "idle");
    assert.equal(await page.getByText(/正在分集/).count(), 0);
    await capture("offline");

    unavailable = false;
    state = "draft";
    jobs = [];
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url + "&theme=dark");
    await expectState("draft");
    assert.equal(await button("开始制作").isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture("mobile");
    await button("开始制作").click();
    await expectState("accepted");
    assert.deepEqual(writes, ["start", "start", "retry-job", "pause", "resume", "start"].map(action => "/drama/demo/pipeline/" + action));
    jobs = [
        { id: "observe", stage: "video", status: "running", waitKind: "verification", waitReason: "原回执暂不可查" },
        { id: "restore", stage: "render", status: "running", waitKind: "restoring", waitReason: "正在补写原任务结果" },
        { id: "up", stage: "render", status: "queued", waitKind: "upstream", waitReason: "等待上一段尾帧" },
        { id: "cap", stage: "assets", status: "queued", waitKind: "resource", waitReason: "等待作品空位" },
        { id: "input", stage: "video", status: "queued", waitKind: "input", waitReason: "请保存本段提示词", error: "先前尝试已结束" },
        { id: "fail", stage: "video", status: "failed", error: "本次提交被拒绝" },
    ];
    await expectState("queued");
    if (await queueToggle.getAttribute("aria-expanded") !== "true") await queueToggle.click();
    const queueRow = id => page.locator('[data-studio-queue-row="pipeline:' + id + '"]');
    for (const [id, label] of [["observe", "待核验"], ["restore", "恢复中"], ["up", "等上游"], ["cap", "等资源"], ["input", "需处理"]]) {
        await queueRow(id).getByText(new RegExp(label)).waitFor();
        assert.equal(await queueRow(id).locator(".animate-spin").count(), 0);
    }
    await page.getByRole("tab", { name: "失败", exact: true }).click();
    await queueRow("fail").waitFor();
    assert.equal(await queueRow("input").count(), 0, "a past error does not make a queued row failed");
    await page.getByRole("tab", { name: "进行中", exact: true }).click();
    await queueRow("observe").click();
    const detail = page.getByRole("dialog").filter({ has: page.locator("[data-studio-queue-detail]") });
    await detail.getByText("状态：待核验").waitFor();
    jobs[0] = { ...jobs[0], status: "succeeded", waitKind: null, waitReason: null };
    await detail.getByText("状态：已完成").waitFor();
    assert.equal(await detail.locator("[data-studio-queue-wait-reason]").count(), 0);
    // A synchronous proposal has no runtime task yet. Its operation and model
    // must stay visible while the exact model receipt catches up.
    await detail.getByRole("button", { name: "Close" }).click().catch(() => page.keyboard.press("Escape"));
    jobs = [{ id: "split", stage: "script", status: "running", attempt: 1, scriptExecution: {
        phase: "proposal", operationId: "proposal-abc", model: "channel::plan", modelConfirmed: true } }];
    await queueRow("split").click();
    await detail.getByText("channel::plan", { exact: true }).waitFor();
    await detail.getByText("分场请求标识", { exact: true }).waitFor();
    await detail.getByText("proposal-abc", { exact: true }).waitFor();
    jobs[0] = { ...jobs[0], runtimeTaskId: "task-repair", scriptExecution: {
        phase: "repair", taskId: "task-repair", model: "channel::split", modelConfirmed: true } };
    await detail.getByText("channel::split", { exact: true }).waitFor();
    await detail.getByText("task-repair", { exact: true }).waitFor();
    await detail.getByText("修复原回包", { exact: true }).waitFor();
    assert.equal(await detail.getByText("proposal-abc", { exact: true }).count(), 0);
    const previousError = "STORYBOARD_DEMAND_INVALID: 自动修复后仍缺少 scenes，旧稿已保留，不能重复生成。";
    jobs[0] = { ...jobs[0], status: "failed", error: previousError, attempts: [{ at: "2026-01-01", attempt: 1, error: previousError }] };
    await detail.getByText("状态：失败").waitFor();
    const attemptError = detail.locator("[data-studio-queue-try]").getByText(previousError, { exact: true });
    await attemptError.waitFor();
    assert.equal(await attemptError.evaluate(el => getComputedStyle(el).whiteSpace), "pre-wrap");
    assert.deepEqual(errors, []);
    console.log("Studio progress checks passed: first read, draft, rejected, submitting, accepted + offline, empty, queued, active, pause/resume, plan, failed, stale read, mobile.");
} finally {
    await browser?.close();
    await server.close();
}
