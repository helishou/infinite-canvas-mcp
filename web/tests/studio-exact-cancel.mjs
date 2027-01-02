import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = mkdtempSync(path.join(os.tmpdir(), "studio-cancel-vite-"));
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."), cacheDir,
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-exact-cancel.html"] },
});
const child = (id, parentTaskId) => ({
    id: "child-" + id, kind: "canvas-video", projectId: "canvas0", nodeId: "node-" + id, segmentId: "same-local-id",
    status: "running", progress: 0.5, ...(parentTaskId ? { parentTaskId } : {}),
});
const parent = (id) => ({
    id: "parent-" + id, kind: "canvas-h3-run", status: "running", projectId: "canvas0", progress: 0.25,
    input: { projectId: "canvas0", runPlan: { plans: [
        { nodeId: "node-" + id, segmentId: "same-local-id" },
        { nodeId: "node-next-" + id, segmentId: "next-local-id" },
    ] } },
});

let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1800, height: 1000 } });
    const writes = [], errors = [];
    let a = child("A1", "parent-A1"), b = child("A2", "parent-A2"), pa = parent("A1"), pb = parent("A2");
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events)\b/.test(url.pathname)) return route.continue();
        const rows = [b, a, pb, pa].filter(Boolean);
        if (url.pathname === "/tasks" && request.method() === "GET") {
            const id = url.searchParams.get("taskId"), status = url.searchParams.get("status");
            const tasks = rows.filter(task => (!id || task.id === id) && (!status || task.status === status));
            return route.fulfill({ json: { ok: true, tasks } });
        }
        if (request.method() !== "GET" && request.method() !== "OPTIONS") writes.push(url.pathname);
        const id = url.pathname.match(/^\/tasks\/([^/]+)\/cancel$/)?.[1];
        if (id) return route.fulfill({ json: { ok: true, task: { id, status: "cancelled" } } });
        return route.fulfill({ json: { ok: true, projects: [], folders: [], models: {}, explicit: {} } });
    });
    await page.goto(origin + "/tests/studio-exact-cancel.html", { waitUntil: "commit" });
    const cards = page.locator("[data-studio-segment-cancel]");
    await cards.nth(2).waitFor({ timeout: 60_000 });
    const dialog = page.getByRole("dialog");

    // The other node's running task is deliberately first in the old list response.
    await cards.nth(0).click();
    await dialog.getByText("未开始的段不会再提交", { exact: false }).waitFor();
    await dialog.getByText("已发送的引擎任务可能继续，但不会自动回写", { exact: false }).waitFor();
    await dialog.getByRole("button", { name: "停止整批", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, ["/tasks/parent-A1/cancel"], "the first node's Clip must cancel only its proven batch");

    b = child("A2");
    await cards.nth(1).click();
    await dialog.getByText("画布立即停止", { exact: false }).waitFor();
    await dialog.getByText("已发送的引擎任务可能继续，但不会自动回写", { exact: false }).waitFor();
    await dialog.getByRole("button", { name: "停止生成", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, ["/tasks/parent-A1/cancel", "/tasks/child-A2/cancel"]);

    a = null; b = null; pa = null;
    await cards.nth(2).click();
    await page.getByText("无法确认本段正在执行的任务", { exact: false }).first().waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal(writes.length, 2);

    a = { ...child("A1", "parent-A1"), nodeId: "node-A2" };
    pa = parent("A1");
    const observed = page.waitForResponse(res => new URL(res.url()).searchParams.get("taskId") === "child-A1");
    await cards.nth(0).click();
    await observed;
    await page.getByRole("button", { name: "停止生成", exact: true }).first().waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal(writes.length, 2);

    a = child("A1", "parent-A1"); pb = null;
    await cards.nth(0).click();
    await dialog.getByText("未开始的段不会再提交", { exact: false }).waitFor();
    await dialog.getByText("已发送的引擎任务可能继续，但不会自动回写", { exact: false }).waitFor();
    // A completed child does not end a still-active batch. The race here is that
    // the batch itself became terminal while the confirmation was open.
    a = { ...a, status: "succeeded" };
    pa = { ...pa, status: "succeeded" };
    await dialog.getByRole("button", { name: "停止整批", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(writes.length, 2);
    assert.deepEqual(errors, []);
    console.log("Studio stop authorizes the exact canvas/node/Clip/runtime; an explicit batch and a single child are independent.");
} finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
}
