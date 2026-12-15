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
        assert.deepEqual(writes, [], "opening, reopening or rejecting a historical issue makes no generation or retry request");
        assert.deepEqual(errors, []);
        await page.close();
        console.log(`PASS ${theme}: correct prompt editor, video card focus, deleted target, healthy and recovered episodes, no mutation`);
    }
} finally {
    await browser?.close();
    await server.close();
}
