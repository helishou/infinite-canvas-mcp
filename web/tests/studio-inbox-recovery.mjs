import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// Real Studio routing and editor; every business API is isolated. Navigation must not submit generation.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const episode = { id: "ep4", canvasId: "canvas4", dramaId: "demo", episodeNumber: 4, title: "第4集", fullPlot: "丹房" };
const segments = [
    { id: "seg-other", title: "无关段", shot_ids: ["shot0"], mode: "T2VA", duration_frames: 120 },
    { id: "seg-prompt", title: "待写提示词段", shot_ids: ["shot1"], mode: "T2VA", duration_frames: 120 },
    { id: "seg-video", title: "待核对视频段", shot_ids: ["shot2"], mode: "T2VA", duration_frames: 120, state: { videoStatus: "failed", videoError: "查询 ComfyUI 任务状态失败" } },
];
const logs = [
    { id: "log-prompt", projectId: "canvas4", nodeId: "text-task", segmentId: "seg-prompt", platform: "canvas-text", status: "failed", error: "Hermes ACP session/prompt 超时" },
    { id: "log-video", projectId: "canvas4", nodeId: "h3", segmentId: "canvas-video-clip", platform: "comfyui", status: "failed", error: "查询 ComfyUI 任务状态失败" },
];
let browser;
try {
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    for (const theme of ["light", "dark"]) {
        const page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
        const writes = [], errors = [];
        let dropPromptOnNextRead = false;
        let healthyLogs = null;
        page.on("pageerror", error => errors.push(error.message));
        await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
        await page.route("**/*", async route => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
            if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && !url.pathname.startsWith("/canvas/draft-sessions/")) writes.push(url.pathname);
            const json = {
                ok: true, projects: [], assets: [], tasks: [], batches: [], versions: [], logs: [], clipVideos: [],
                folders: [{ id: "demo", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
                lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 },
            };
            if (url.pathname === "/drama/projects/demo/episodes") json.episodes = [episode];
            if (url.pathname === "/generation-logs") json.logs = healthyLogs ?? logs;
            if (url.pathname === "/drama/demo/pipeline/status") {
                json.jobs = [];
                json.jobCounts = { failed: 0, retryableFailed: 0, running: 0, queued: 0, succeeded: 0 };
            }
            if (url.pathname === "/drama/episodes/ep4") {
                json.episode = episode;
                json.canvas = { id: "canvas4", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: [
                    { id: "canvas-video-clip", productionClipProjection: { targetId: "seg-video" }, prompt: "丹炉明灭",
                        ...(healthyLogs ? { status: "success" } : { status: "failed", errorDetails: "查询 ComfyUI 任务状态失败" }) },
                ] } }] };
            }
            if (url.pathname === "/drama/episodes/ep4/production") {
                const active = healthyLogs ? segments.map(segment => ({ ...segment, state: {} }))
                    : dropPromptOnNextRead ? segments.filter(item => item.id !== "seg-prompt") : segments;
                json.production = { episodeId: "ep4", revision: 1, draft: { director: { assets: {}, source: {
                    version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
                    fps_num: 24, fps_den: 1, scenes: [],
                    shots: active.flatMap(segment => segment.shot_ids.map(id => ({ id, duration_frames: 120, visual: "镜头画面" }))),
                    segments: active,
                } } } };
            }
            return route.fulfill({ json });
        });
        const entry = origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep4&theme=" + theme;
        await page.goto(entry);
        const inboxTab = page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: /待处理/ });
        await inboxTab.click();
        const inbox = page.locator("[data-studio-inbox]");
        const retryAll = inbox.getByRole("button", { name: "全部重试", exact: true });
        await retryAll.waitFor();
        await inbox.locator("[data-studio-inbox-summary]").getByText(/2 项历史日志不可重试/).waitFor();
        assert.equal(await retryAll.isDisabled(), true, "historical logs are not jobs");
        assert.equal(await inbox.locator("[data-studio-logonly-hint]").count(), 2, "both historical failures are labelled");
        const generation = inbox.locator('[data-studio-inbox-section="generation"]');
        assert.equal(await generation.locator("article").count(), 2);
        await inbox.getByRole("button",{name:/^生成异常 ·/}).click();
        assert.equal(await inbox.locator('[data-studio-inbox-section="decision"]').count(),0);
        assert.equal(await generation.locator("article").count(),2);
        await inbox.getByRole("button",{name:/^全部事项 ·/}).click();


        const writePrompt = inbox.getByRole("button", { name: "去本段撰写提示词", exact: true });
        await writePrompt.click();
        const editor = page.locator("[data-studio-segment-editor]");
        await editor.getByRole("button", { name: /撰写提示词/ }).first().waitFor();
        assert.match(await editor.innerText(), /待写提示词段/);
        assert.doesNotMatch(await editor.innerText(), /待核对视频段|无关段/);
        await page.keyboard.press("Escape");
        await editor.waitFor({ state: "hidden" });

        await inboxTab.click();
        await inbox.getByRole("button", { name: "查看本段视频与任务", exact: true }).click();
        const video = page.locator('[data-segment="seg-video"]');
        await video.locator("[data-studio-segment-generate]").waitFor();
        await page.waitForFunction(() => document.activeElement?.getAttribute("data-segment") === "seg-video");
        assert.equal(await editor.count(), 0, "video failures focus the card rather than rewriting its prompt");

        await inboxTab.click();
        await writePrompt.waitFor();
        dropPromptOnNextRead = true;
        await writePrompt.click();
        await page.getByText(/该历史段已删除、重新拆分或无法唯一对应当前段/).waitFor();
        assert.equal(await editor.count(), 0, "deleted targets never fall back to a different segment");
        // A mapped H3 Clip is an address for historical failures, not a failure in itself.
        for (const history of [[], [
            { ...logs[0], id: "recovered", status: "success", error: "", finishedAt: "2026-12-13T07:02:00Z" },
            { ...logs[0], finishedAt: "2026-12-13T07:01:00Z" },
        ]]) {
            healthyLogs = history;
            await page.goto(entry);
            await page.locator('[data-studio-panel="script"]').waitFor();
            const tone = await page.locator("[data-studio-episode-tone]").first().getAttribute("data-studio-episode-tone");
            await inboxTab.click();
            await inbox.locator("[data-studio-inbox-summary]").getByText(/共 \d+ 类/).waitFor();
            const badge = (await inboxTab.innerText()).trim();
            const text = await inbox.innerText();
            assert.equal(badge, "待处理", "healthy or recovered Clips should never create pending failures");
            assert.equal(tone, "pending");
            assert.match(text, /1 集待审阅/);
            assert.equal(await inbox.locator("[data-studio-logonly-hint]").count(), 0, "review cards are not historical failures");
            assert.doesNotMatch(text, /个生成任务失败|Hermes ACP/);
        }
        await checkQueueNavigation(page, entry);
        await checkQueuePolling(page, entry);
        assert.deepEqual(writes, [], "queue and inbox navigation never generate, retry or cancel");
        assert.deepEqual(errors, []);
        await page.close();
        console.log(`PASS ${theme}: correct prompt editor, video card focus, deleted target, healthy and recovered episodes, no mutation`);
    }
} finally {
    await browser?.close();
    await server.close();
}

// Both episodes deliberately reuse the same Clip IDs and titles. Two H3 nodes also reuse a local Clip ID.
async function checkQueueNavigation(page, entry) {
    const other = { ...episode, id: "ep5", canvasId: "canvas5", episodeNumber: 5, title: "第5集" };
    const row = (episodeId, segmentId, stage, status, waitReason) => ({
        id: `seg:${episodeId}:${segmentId}:${stage}`, label: "同名段", episodeId, segmentId, stage, status, waitReason,
    });
    await page.route("**/drama/**", async route => {
        const url = new URL(route.request().url());
        if (route.request().method() !== "GET") return route.fallback();
        if (url.pathname === "/drama/projects/demo/episodes") return route.fulfill({ json: { ok: true, episodes: [episode, other] } });
        if (url.pathname === "/drama/demo/pipeline/status") return route.fulfill({ json: {
            ok: true, jobs: [{ id: "episode-job", stage: "video", episodeId: episode.id, status: "queued" }],
            segmentJobs: [
                row(episode.id, "seg-video", "video", "succeeded"),
                row(other.id, "seg-video", "video", "queued", "等待前一段完成"),
                row(episode.id, "seg-prompt", "prompts", "failed"),
                row(other.id, "reused-local-id", "prompts", "failed"),
            ],
        } });
        if (url.pathname === "/drama/episodes/ep5") return route.fulfill({ json: { ok: true, episode: other, canvas: {
            id: other.canvasId, nodes: segments.slice(1).map(({ id }) => ({
                id: "h3-" + id, type: "minimax-h3:video", metadata: { segments: [
                    { id: "reused-local-id", productionClipProjection: { targetId: id } },
                ] },
            })),
        } } });
        if (url.pathname !== "/drama/episodes/ep5/production") return route.fallback();
        return route.fulfill({ json: { ok: true, production: { episodeId: other.id, revision: 1, draft: { director: { assets: {}, source: {
            version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, fps_num: 24, fps_den: 1, scenes: [],
            shots: segments.flatMap(s => s.shot_ids.map(id => ({ id, duration_frames: 120, visual: "镜头画面" }))),
            segments,
        } } } } } });
    });
    await page.goto(entry);
    const queue = page.locator("[data-studio-queue-toggle]");
    const locate = page.locator("[data-studio-queue-locate]");
    const editor = page.locator("[data-studio-segment-editor]");
    const open = async id => {
        if (await queue.getAttribute("aria-expanded") !== "true") await queue.click();
        await page.locator(`[data-studio-queue-row="${id}"]`).click();
        await locate.waitFor();
    };
    const atEpisode = id => assert.equal(new URL(page.url()).searchParams.get("episodeId"), id);
    await open("seg:ep5:seg-video:video");
    assert.match(await page.locator("[data-studio-queue-wait-reason]").innerText(), /等待前一段完成/);
    await locate.click();
    await locate.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-segment") === "seg-video");
    atEpisode(other.id);
    assert.equal(await page.locator('[data-segment][aria-current="true"]').getAttribute("data-segment"), "seg-video");
    assert.equal(await editor.count(), 0);

    await open("seg:ep4:seg-prompt:prompts");
    assert.match(await locate.innerText(), /提示词/);
    await locate.click();
    await locate.waitFor({ state: "hidden" });
    await editor.getByRole("button", { name: /撰写提示词/ }).first().waitFor();
    atEpisode(episode.id);
    assert.match(await editor.innerText(), /待写提示词段/);
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });

    await open("seg:ep5:reused-local-id:prompts");
    await locate.click();
    await page.getByText(/无法唯一定位/).waitFor();
    assert.match(await locate.innerText(), /本集分镜/);
    await locate.click();
    await locate.waitFor({ state: "hidden" });
    atEpisode(other.id);
    assert.equal(await editor.count(), 0, "an orphan ID must not open another Clip's prompt");

    await open("pipeline:episode-job");
    assert.match(await locate.innerText(), /本集分镜/);
    assert.ok(await page.locator("[data-studio-queue-cancel]").isVisible(), "episode-level cancellation is still available");
    await locate.click();
    await locate.waitFor({ state: "hidden" });
    atEpisode(episode.id);
    console.log("PASS queue navigation: exact cross-episode Clip and prompt, ambiguous ID, episode fallback");
}

async function checkQueuePolling(page, entry) {
    const terminal = { id: "finished", stage: "script", episodeId: "ep4", status: "succeeded", label: "完成的改编" };
    const pending = { id: "waiting", stage: "video", episodeId: "ep5", status: "queued", waitReason: "等待调度" };
    const reads = [];
    let archived = false;
    await page.route(/\/drama\/demo\/pipeline(?:\/status)?(?:\?|$)/, route => {
        const url = new URL(route.request().url());
        reads.push(url.pathname);
        return route.fulfill({ json: {
            ok: true, pipeline: { status: "running" }, jobs: archived ? [terminal] : [terminal, pending],
            jobCounts: { queued: archived ? 0 : 1, running: 0, succeeded: 1, failed: 0 },
        } });
    });
    await page.clock.install();
    await page.goto(entry);
    await page.locator("[data-studio-queue-toggle]").click();
    const terminalRow = page.locator('[data-studio-queue-row="pipeline:finished"]');
    const pendingRow = page.locator('[data-studio-queue-row="pipeline:waiting"]');
    await terminalRow.waitFor();
    await pendingRow.waitFor();
    await page.getByRole("tab", { name: "进行中", exact: true }).click();
    assert.equal(await terminalRow.count(), 0);
    assert.match(await pendingRow.innerText(), /等待调度/);
    await page.getByRole("tab", { name: "全部", exact: true }).click();
    assert.equal(await terminalRow.count(), 1);
    const initial = reads.splice(0);
    archived = true;
    await page.clock.fastForward(3100);
    await pendingRow.waitFor({ state: "detached" });
    assert.equal(await terminalRow.count(), 1);
    console.log(JSON.stringify({ initialQueueGets: initial, busyTickGets: reads }));
    assert.ok(initial.every(path => path === "/drama/demo/pipeline/status"));
    assert.deepEqual(reads, ["/drama/demo/pipeline/status"]);
}
