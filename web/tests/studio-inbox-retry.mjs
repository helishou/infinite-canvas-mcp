import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = mkdtempSync(path.join(os.tmpdir(), "studio-retry-vite-"));
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."), cacheDir,
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-inbox-retry.html"] },
});
const episode = { id: "ep4", canvasId: "canvas4", dramaId: "demo", episodeNumber: 4, title: "第4集", fullPlot: "丹房" };
const targets = ["A", "B", "VIDEO", "PROMPT"];
const shots = targets.map(id => ({ id: "shot-" + id, duration_frames: 48, visual: "镜头 " + id }));
const segments = targets.map(id => ({ id, shot_ids: ["shot-" + id], title: "段 " + id }));
const nodes = [{ id: "h3", type: "minimax-h3:video", metadata: { segments: [{
    id: "physical-video", productionClipProjection: { targetId: "VIDEO" }, prompt: "丹炉明灭", status: "failed",
    errorDetails: "查询 ComfyUI 任务状态失败",
}] } }];
const real = {
    "job-real-a": { jobId: "job-real-a", kind: "segment_failed", stage: "segment_video", severity: "error", title: "第 4 集 · 第 1 段视频", episodeId: "ep4", detail: "工作流执行失败" },
    "job-real-b": { jobId: "job-real-b", kind: "segment_failed", stage: "segment_prompt", severity: "error", title: "第 4 集 · 第 2 段提示词", episodeId: "ep4", detail: "正文校验不通过" },
};
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1450, height: 900 } });
    const writes = [], originalTaskReads = [], errors = [], done = new Set();
    let refuseB = true;
    let dropA = false;
    let retryVersion;
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.push({ path: url.pathname, body: request.postDataJSON() });
        const json = { ok: true, folders: [{ id: "demo", isDrama: true, name: "短剧" }], projects: [], assets: [], logs: [], tasks: [], clips: [], batches: [], models: {}, explicit: {} };
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = [episode];
        if (url.pathname === "/drama/episodes/ep4") Object.assign(json, { episode, canvas: { nodes } });
        if (url.pathname === "/drama/episodes/ep4/production") json.production = { episodeId: "ep4", revision: 1, draft: { director: { source: { shots, segments } } } };
        if (url.pathname === "/drama/demo/pipeline/status") Object.assign(json, {
            jobs: [],
            jobCounts: { failed: 3 - done.size, retryableFailed: 3 - done.size, running: 0, queued: done.size, succeeded: 0 },
            inbox: Object.values(real).filter(item => !done.has(item.jobId)),
            segmentJobs: [
                { id: "seg:ep4:A:video", jobId: "job-real-a", retryVersion, stage: "video", segmentId: "A", episodeId: "ep4", status: done.has("job-real-a") ? "queued" : "failed" },
                { id: "seg:ep4:B:prompts", jobId: "job-real-b", stage: "prompts", segmentId: "B", episodeId: "ep4", status: done.has("job-real-b") ? "queued" : "failed" },
                { id: "seg:ep4:old:video", stage: "video", segmentId: "old", episodeId: "ep4", status: "failed" },
            ],
        });
        if (url.pathname === "/generation-logs") json.logs = [
            { id: "old-prompt", projectId: "canvas4", nodeId: "text-node", segmentId: "PROMPT", platform: "canvas-text", status: "failed", error: "Hermes ACP session/prompt 超时" },
            { id: "old-video", runtimeTaskId: "old-engine-task", projectId: "canvas4", nodeId: "h3", segmentId: "physical-video", platform: "comfyui", status: "failed", error: "查询 ComfyUI 任务状态失败" },
        ];
        if (url.pathname === "/tasks/old-engine-task" || (url.pathname === "/tasks" && url.searchParams.get("taskId") === "old-engine-task")) {
            const view = url.searchParams.get("view");
            originalTaskReads.push({ method: request.method(), path: url.pathname, view });
            if (request.method() === "GET" && url.pathname === "/tasks/old-engine-task" && view === "receipt") {
                json.task = { id: "old-engine-task", kind: "canvas-video", projectId: "canvas4", nodeId: "h3", segmentId: "physical-video",
                    status: "running", params: { engineObservationBlocked: true } };
            }
        }
        if (url.pathname === "/drama/demo/pipeline/retry-job") {
            const { jobId } = request.postDataJSON();
            if (jobId === "job-real-b" && refuseB) return route.fulfill({ status: 409, json: { ok: false, error: "该项状态已变化" } });
            if (!real[jobId]) return route.fulfill({ status: 404, json: { ok: false, error: "无正式作业" } });
            done.add(jobId);
            if (jobId === "job-real-a" && dropA) return route.abort("timedout");
            json.jobId = jobId;
        }
        return route.fulfill({ json });
    });
    await page.goto(origin + "/tests/studio-inbox-retry.html?dramaId=demo&episodeId=ep4", { waitUntil: "commit" });
    const navigation = page.getByRole("navigation", { name: "制作台视图" });
    await navigation.getByRole("button", { name: /待处理/ }).click({ timeout: 60_000 });
    const inbox = page.locator("[data-studio-inbox]");
    await inbox.getByText(/2 项已列出.*1 项未列出身份，不会重试/).waitFor();
    assert.deepEqual(await inbox.locator("[data-studio-retry-job]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-studio-retry-job")).sort()), ["job-real-a", "job-real-b"]);
    await inbox.getByRole("button", { name: "检查原任务", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("原任务状态尚不能确认", { exact: false }).waitFor();
    assert.deepEqual(originalTaskReads, [{ method: "GET", path: "/tasks/old-engine-task", view: "receipt" }]);
    assert.deepEqual(writes, []);
    await dialog.getByRole("button", { name: "OK", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await inbox.getByRole("button", { name: "重试已确认项", exact: true }).click();
    await dialog.getByText("后端另统计 1 项未列出身份，本次不会提交。", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "确认重新排队" }).click();
    const result = page.getByRole("dialog", { name: "已确认重新排队 1 项 · 1 项未重新排队", exact: true });
    await result.locator(".ant-modal-confirm-title").waitFor();
    await result.getByText("该项状态已变化", { exact: false }).waitFor();
    assert.deepEqual(writes, [
        { path: "/drama/demo/pipeline/retry-job", body: { jobId: "job-real-a" } },
        { path: "/drama/demo/pipeline/retry-job", body: { jobId: "job-real-b" } },
    ]);
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await result.waitFor({ state: "hidden" });
    refuseB = false;
    await inbox.locator('[data-studio-retry-job="job-real-b"]').click();
    await dialog.getByRole("button", { name: "确认重试" }).click();
    await page.getByText("已确认重新排队 1 项（尝试次数已重置）", { exact: true }).waitFor();
    assert.deepEqual(writes.at(-1), { path: "/drama/demo/pipeline/retry-job", body: { jobId: "job-real-b" } });
    assert.equal(writes.length, 3);

    // Simulate a POST accepted by Backend whose response never reaches the browser.
    done.delete("job-real-a");
    dropA = true;
    await page.reload({ waitUntil: "commit" });
    await navigation.getByRole("button", { name: /待处理/ }).click({ timeout: 60_000 });
    const retryA = inbox.locator('[data-studio-retry-job="job-real-a"]');
    await retryA.waitFor();
    await retryA.evaluate(button => { button.click(); button.click(); });
    const confirmation = page.getByRole("dialog", { name: "重试：第 4 集 · 第 1 段视频？", exact: true });
    await confirmation.locator(".ant-modal-confirm-title").waitFor();
    assert.equal(await confirmation.count(), 1);
    await confirmation.getByRole("button", { name: "确认重试" }).click();
    const unknown = page.getByRole("dialog", { name: "已确认重新排队 0 项 · 1 项未收到回执", exact: true });
    await unknown.getByText("该作业当前已在队列，请勿重复提交", { exact: false }).waitFor();
    await retryA.waitFor({ state: "hidden" });
    assert.equal(writes.filter(write => write.body?.jobId === "job-real-a").length, 2);
    assert.equal(writes.length, 4);
    await unknown.getByRole("button", { name: "OK", exact: true }).click();
    await unknown.waitFor({ state: "hidden" });

    // Another tab completes a retry and the same job fails again before confirmation.
    done.delete("job-real-a");
    dropA = false;
    retryVersion = "a".repeat(64);
    await page.reload({ waitUntil: "commit" });
    await navigation.getByRole("button", { name: /待处理/ }).click({ timeout: 60_000 });
    await retryA.click();
    await confirmation.locator(".ant-modal-confirm-title").waitFor();
    retryVersion = "b".repeat(64);
    await confirmation.getByRole("button", { name: "确认重试" }).click();
    const stale = page.getByRole("dialog", { name: "已确认重新排队 0 项 · 1 项未重新排队", exact: true });
    await stale.getByText("当前状态或归属已变化", { exact: false }).waitFor();
    assert.equal(writes.length, 4, "stale dialog must not submit the new failure");
    await stale.getByRole("button", { name: "OK", exact: true }).click();
    await stale.waitFor({ state: "hidden" });
    await retryA.click();
    await confirmation.getByRole("button", { name: "确认重试" }).click();
    await retryA.waitFor({ state: "hidden" });
    assert.equal(writes.length, 5);
    assert.deepEqual(writes.at(-1).body, { jobId: "job-real-a", retryVersion });
    assert.deepEqual(errors, []);
    console.log("Studio retries confirmed job IDs only; separates unseen work, partial failures and read-only remote observation.");
} finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
}
