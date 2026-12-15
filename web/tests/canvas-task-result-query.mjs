import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = mkdtempSync(path.join(os.tmpdir(), "canvas-task-vite-"));
const server = await createServer({
    cacheDir,
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/canvas-task-result-query.html"] },
});
const task = (id, projectId, nodeId, status = "running") => ({
    id, projectId, nodeId, status, segmentId: "same-clip", kind: "canvas-video", progress: 0,
    createdAt: "2026-01-01T01:00:00Z", updatedAt: "2026-01-01T01:00:00Z",
});
const a = task("task-a", "canvas0", "same-node");
const a2 = task("task-a2", "canvas0", "node-a2");
const b = task("task-b", "canvas1", "same-node");
const node = (id, title, offset) => ({
    id, title, metadata: { segments: [...Array.from({ length: offset }, (_, i) => ({ id: "padding-" + i })), { id: "same-clip" }] },
});
const projects = {
    canvas0: { nodes: [node("same-node", "第一集 H3", 0), node("node-a2", "第一集另一节点", 2)] },
    canvas1: { nodes: [node("same-node", "第二集 H3", 1)] },
};
const deferred = (label) => {
    let resolve;
    const promise = new Promise((finish, reject) => {
        const timer = setTimeout(() => reject(new Error("Fixture gate did not arrive: " + label)), 15_000);
        timer.unref();
        resolve = () => { clearTimeout(timer); finish(); };
    });
    return { resolve, promise };
};

let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1400, height: 930 } });
    const errors = [], writes = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    let hold = null;
    let confirmedA = a;
    let runningReads = 0;
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events)\b/.test(url.pathname)) return route.continue();
        if (!["GET", "OPTIONS", "HEAD"].includes(request.method())) writes.push(url.pathname);
        const project = url.searchParams.get("projectId");
        if (url.pathname === "/tasks") {
            const status = url.searchParams.get("status");
            if (project === "canvas0" && status === "running") runningReads++;
            const rows = project === "canvas0" ? [confirmedA, a2] : project === "canvas1" ? [b] : [];
            const tasks = status ? rows.filter(row => row.status === status) : rows;
            if (hold && project === "canvas0" && !status) {
                const delayed = hold;
                hold = null;
                delayed.started.resolve();
                await delayed.release.promise;
                try { await route.fulfill({ json: { ok: true, tasks } }); }
                finally { delayed.served.resolve(); }
                return;
            }
            return route.fulfill({ json: { ok: true, tasks } });
        }
        if (url.pathname === "/canvas/projects/canvas0") return route.fulfill({ json: { ok: true, project: projects.canvas0 } });
        if (url.pathname === "/canvas/projects/canvas1") return route.fulfill({ json: { ok: true, project: projects.canvas1 } });
        if (url.pathname === "/drama/projects/demo/episodes") return route.fulfill({ json: { ok: true, episodes: [
            { id: "ep0", canvasId: "canvas0", title: "起", episodeNumber: 1 },
            { id: "ep1", canvasId: "canvas1", title: "承", episodeNumber: 2 },
        ] } });
        return route.fulfill({ json: { ok: true, folders: [], tasks: [], logs: [] } });
    });
    await page.goto(origin + "/tests/canvas-task-result-query.html", { waitUntil: "commit" });
    await page.getByRole("button", { name: /任务中心/ }).click({ timeout: 60_000 });
    const dialog = page.getByRole("dialog", { name: "任务与生成日志" });
    const canvasPicker = dialog.getByRole("combobox").first();
    const chooseCanvas = async name => {
        await canvasPicker.click();
        await page.getByTitle(name, { exact: true }).click();
    };
    const row = id => dialog.getByText(id, { exact: true }).locator("xpath=ancestor::div[contains(@class, 'rounded-lg')][1]");
    const refresh = async () => {
        const button = dialog.getByRole("button", { name: "刷新" }).and(page.locator("button:not(.ant-btn-loading)"));
        await button.click();
    };
    const delayNextA = () => (hold = { started: deferred("request started"), release: deferred("test releases request"), served: deferred("server finished response") });
    const rendered = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await row("task-a").waitFor();

    if (!process.argv.includes("--labels") && !process.argv.includes("--event")) {
        const delayed = delayNextA();
        await refresh();
        await delayed.started.promise;
        await chooseCanvas("第2集 · 承");
        await row("task-b").waitFor();
        delayed.release.resolve();
        await delayed.served.promise;
        await rendered();
        assert.equal(await row("task-a").count(), 0, "the released first canvas snapshot must not replace the second canvas");
        assert.equal(await row("task-b").count(), 1);
        await chooseCanvas("第1集 · 起");
        await row("task-a").waitFor();
    }
    if (!process.argv.includes("--labels")) {
        const delayed = delayNextA();
        await refresh();
        await delayed.started.promise;
        confirmedA = { ...a, status: "succeeded", progress: 1, updatedAt: "2026-01-01T01:00:02Z" };
        await page.evaluate(payload => window.dispatchEvent(new CustomEvent("backend-event", { detail: {
            type: "task.completed", entityId: payload.id, payload,
        } })), confirmedA);
        await row("task-a").getByText("succeeded", { exact: true }).waitFor();
        delayed.release.resolve();
        await delayed.served.promise;
        await rendered();
        assert.equal(await row("task-a").getByText("succeeded", { exact: true }).count(), 1, "a GET started before task completion must not restore running");
        assert.equal(await row("task-a").getByRole("button", { name: "取消" }).count(), 0);
        await page.getByText("1", { exact: true }).and(page.getByLabel("活动计时任务")).waitFor();
        const beforeFilter = runningReads;
        await dialog.getByRole("combobox").nth(1).click();
        await page.getByTitle("运行中", { exact: true }).click();
        await row("task-a2").waitFor();
        assert.equal(await row("task-a").count(), 0);
        assert.equal(runningReads, beforeFilter, "the status-filtered modal reuses the active badge/timing snapshot");
        await dialog.getByRole("combobox").nth(1).click();
        await page.getByTitle("全部状态", { exact: true }).click();
    }
    await chooseCanvas("全部画布");
    await row("task-b").waitFor();
    assert.match(await row("task-a").innerText(), /第一集 H3.*Clip 1/s);
    assert.match(await row("task-a2").innerText(), /第一集另一节点.*Clip 3/s);
    assert.match(await row("task-b").innerText(), /第二集 H3.*Clip 2/s);
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    console.log("Canvas task list isolates late snapshots and labels by canvas/node/Clip; no mutations");
} finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
}
