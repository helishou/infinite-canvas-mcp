import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = mkdtempSync(path.join(os.tmpdir(), "studio-queue-stop-"));
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."), cacheDir,
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const v = digit => digit.repeat(64);
const seg = (id, stage, status, stopVersion, jobId = "job-" + id) => ({
    id: "seg:ep4:" + id + ":" + stage, segmentId: id, episodeId: "ep4", stage, status, jobId, stopVersion,
    // This is display-only history, never a task to cancel.
    runtimeTaskId: "old-log-" + id, label: id,
});
const segments = [
    seg("queued", "prompts", "queued", v("a")), seg("running", "video", "running", v("b")),
    seg("race", "video", "queued", v("c")), seg("replaced", "prompts", "running", v("d")),
    seg("old-log", "video", "running", undefined), seg("terminal", "video", "succeeded", undefined),
    seg("moved", "video", "running", v("e")), seg("removed", "prompts", "queued", v("2")),
];
const jobs = [{ id: "episode-script", episodeId: "ep4", stage: "script", status: "queued" }];
const episode = { id: "ep4", canvasId: "canvas4", dramaId: "demo", episodeNumber: 4, title: "第4集" };
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const mobile = process.argv.includes("--mobile");
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: mobile });
    const click = locator => mobile ? locator.tap({ timeout: 60_000 }) : locator.click({ timeout: 60_000 });
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    const writes = [], stopped = [], errors = [];
    let advanceAtPost = false;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const json = { ok: true, folders: [{ id: "demo", isDrama: true, name: "短剧" }], projects: [], assets: [], logs: [], tasks: [], clips: [], batches: [], models: {}, explicit: {} };
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.push({ path: url.pathname, body: request.postDataJSON() });
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = [episode];
        if (url.pathname === "/drama/episodes/ep4") Object.assign(json, { episode, canvas: { nodes: [] } });
        if (url.pathname === "/drama/demo/pipeline/status") Object.assign(json, { jobs, segmentJobs: segments, jobCounts: { running: 4, queued: 3 }, inbox: [] });
        if (url.pathname === "/drama/demo/pipeline/cancel-job") {
            const { jobId, stopVersion } = request.postDataJSON();
            const row = segments.find(s => s.jobId === jobId) || jobs.find(j => j.id === jobId);
            if (advanceAtPost) { advanceAtPost = false; row.stopVersion = v("f"); }
            if (!row || row.stopVersion !== stopVersion) return route.fulfill({ status: 409, json: { ok: false, error: "作业已变化" } });
            stopped.push(jobId);
            row.status = "canceled";
            delete row.stopVersion;
            Object.assign(json, { jobId, canceled: true });
        }
        return route.fulfill({ json });
    });

    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep4", { waitUntil: "commit" });
    await click(page.locator("[data-studio-queue-toggle]"));
    const detail = page.getByRole("dialog").filter({ has: page.locator("[data-studio-queue-detail]") });
    const open = async id => {
        await click(page.locator('[data-studio-queue-row="' + id + '"]'));
        await detail.locator("[data-studio-queue-detail]").waitFor();
    };
    const close = async () => { await click(detail.locator("button.ant-modal-close")); await detail.waitFor({ state: "hidden" }); };
    const stop = detail.locator("[data-studio-queue-cancel]");
    const clickStop = async name => { await click(detail.getByRole("button", { name, exact: true })); await detail.waitFor({ state: "hidden" }); };
    const post = body => ({ path: "/drama/demo/pipeline/cancel-job", body });

    await open(segments[0].id);
    await clickStop("取消排队");
    await open(segments[1].id);
    await clickStop("停止作业");

    await open(segments[2].id);
    await detail.getByRole("button", { name: "取消排队" }).waitFor();
    segments[2].status = "running";
    segments[2].runtimeTaskId = "assigned-after-dequeue";
    // Wait for the real Studio polling effect. No rerender or store injection.
    await clickStop("停止作业");
    assert.deepEqual(writes, [post({ jobId: "job-queued", stopVersion: v("a") }),
        post({ jobId: "job-running", stopVersion: v("b") }), post({ jobId: "job-race", stopVersion: v("c") })]);

    // Same row ID and same job ID, another attempt, change happens between render and POST.
    await open(segments[3].id);
    advanceAtPost = true;
    await click(stop);
    await detail.getByText("作业状态已变化，请重新打开当前作业查看。", { exact: true }).waitFor();
    assert.equal(await stop.count(), 0);
    assert.deepEqual(writes.at(-1), post({ jobId: "job-replaced", stopVersion: v("d") }));
    assert.equal(stopped.includes("job-replaced"), false);
    await close();
    await open(segments[3].id);
    await clickStop("停止作业");
    assert.deepEqual(writes.at(-1), post({ jobId: "job-replaced", stopVersion: v("f") }));

    // Poll replaces an entire job while the old detail is open; closing/reopening is required.
    await open(segments[6].id);
    await stop.waitFor();
    segments[6].jobId = "job-replacement"; segments[6].stopVersion = v("1");
    await detail.getByText("作业状态已变化，请重新打开当前作业查看。", { exact: true }).waitFor();
    assert.equal(await stop.count(), 0);
    await close();

    await open(segments[7].id);
    await stop.waitFor();
    segments.pop();
    await detail.getByText("作业状态已变化，请重新打开当前作业查看。", { exact: true }).waitFor();
    assert.equal(await stop.count(), 0, "disappeared job must never keep a cached action");
    await close();

    for (const row of [segments[4], segments[5]]) {
        await open(row.id);
        assert.equal(await stop.count(), 0, "historical log or terminal job must not be actionable");
        await close();
    }
    await open("pipeline:episode-script");
    await clickStop("取消排队");
    assert.deepEqual(writes.at(-1), post({ jobId: "episode-script" }));
    assert.equal(writes.length, 6);
    assert.deepEqual(stopped, ["job-queued", "job-running", "job-race", "job-replaced", "episode-script"]);
    assert.deepEqual(errors, []);
    console.log(mobile ? "390×844 touch" : "1440×900 mouse", "Studio queue: exact queued/running stops, queued-to-running race, pinned attempt, replacement, history and legacy job passed.");
} finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
}
