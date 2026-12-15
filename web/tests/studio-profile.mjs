import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// Run under studio-refresh.mjs --profile. All network responses are generated here.
export async function checkStudioProfile(page, origin, theme) {
    const episodes = Array.from({length: 24}, (_, i) => ({ id: "ep" + i, canvasId: "canvas" + i, title: "Benchmark " + i, episodeNumber: i + 1, fullPlot: ("剧情、镜头和参考图 ".repeat(280)) }));
    const shots = Array.from({length: 48}, (_, i) => ({ id: "S" + i, story_order: i, visual: "画面 " + i, duration_frames: 48 }));
    const segments = Array.from({length: 16}, (_, i) => ({ id: "A" + i, shot_ids: shots.slice(i*3, i*3+3).map(s=>s.id) }));
    const source = { fps_num: 24, fps_den: 1, shots, segments };
    const videos = id => segments.map((s, i) => ({
        id: id + "-clip-" + i, productionClipProjection: { targetId: s.id }, duration: 6,
        resultStorageKey: "video:" + id + "-clip-" + i, status: "success",
    }));
    const summary = { shotIds: shots.map(s=>s.id), segmentIds: segments.map(s=>s.id), promptIds: segments.map(s=>s.id), durationSec: 75.125, durationSource: "media-file" };
    const versions = Array.from({length: 20}, (_, i) => ({ version: 20-i, stage: "director", createdAt: "2026-01-01", summary, clipVideoCount: 16 }));
    const durations = Object.fromEntries(episodes.map(ep => [ep.id, { durationMs: 75125, durationSource: "media-file" }]));
    const fixture = args => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=20", "-threads", "1", ...args]);
    const image = fixture(["-frames:v", "1", "-c:v", "libwebp", "-f", "image2pipe", "pipe:1"]);
    const film = fixture(["-c:v", "libvpx", "-f", "webm", "pipe:1"]);
    let step = { requests:0, historyReads:0, durationReads:0, versionPayloadBytes:0, posterBytes:0, videoBytes:0 };
    let start = 0;
    const json = (route, data) => route.fulfill({ json: { ok: true, ...data } });
    await page.addInitScript(() => {
        window.studioLongTasks = [];
        new PerformanceObserver(list => window.studioLongTasks.push(...list.getEntries().map(e => ({ start:e.startTime, duration:e.duration })))).observe({ entryTypes: ["longtask"] });
    });
    await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (/^\/(drama|canvas|generation-logs|runtime)(\/|$)/.test(url.pathname)) step.requests++;
        if (url.pathname === "/drama/projects/demo/episodes") return json(route, { episodes });
        if (url.pathname === "/drama/projects/demo/version-durations") {
            step.durationReads++; step.versionPayloadBytes += Buffer.byteLength(JSON.stringify({ ok:true, durations }));
            return json(route, { durations });
        }
        const ep = /^\/drama\/episodes\/(ep\d+)(.*)$/.exec(url.pathname);
        if (ep) {
            const [, id, suffix] = ep;
            if (!suffix) return json(route, { canvas: { nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: videos(id) } }] } });
            if (suffix === "/production") return json(route, { production: { revision: 20, publishedVersion: 20, episodeId: id, draft: { director: { source, workflow: { finalResource: { storageKey: "video:" + id + "-final", durationSec: 60 } } } } } });
            if (suffix.endsWith("/version-compare/versions")) {
                step.historyReads++; step.versionPayloadBytes += Buffer.byteLength(JSON.stringify({ ok:true, versions }));
                return json(route, { versions });
            }
            if (suffix.endsWith("/clip-videos/current")) return json(route, {
                clipVideos: videos(id).map((clip, i) => ({ clipId: segments[i].id, storageKey: clip.resultStorageKey, status: "success" })),
            });
        }
        if (url.pathname.startsWith("/media/")) {
            if (url.searchParams.has("poster")) {
                step.posterBytes += image.length;
                return route.fulfill({ contentType: "image/webp", body: image });
            }
            step.videoBytes += film.length;
            return route.fulfill({ contentType: "video/webm", body: film });
        }
        return route.fallback();
    });
    const record = async (label, action) => {
        for (const key of Object.keys(step)) step[key]=0;
        await action();
        const observed = {...step};
        const sample = await page.evaluate(() => ({
            now:performance.now(), tasks:window.studioLongTasks || [],
        }));
        const end = sample.now;
        const tasks = sample.tasks.filter(x=>x.start >= start && x.start < end);
        console.log(JSON.stringify({stage:label, ...observed, readyMs:Math.round(end-start), cpuLongTasks:tasks.length, cpuLongTaskMs:Math.round(tasks.reduce((a,t)=>a+t.duration, 0))}));
        start = end;
    };
    await page.setViewportSize({ width:1440, height:980 });
    page.setDefaultTimeout(15000);
    await record("open", async () => {
        await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
        await page.locator('[data-studio-panel="script"]').waitFor();
        await page.waitForFunction(() => /1分15秒/.test(document.querySelector('#studio-episodes').innerText));
    });
    assert.equal(step.historyReads + step.durationReads, process.argv.includes("--profile-baseline") ? 24 : 1);
    await record("switch episode", async () => {
        const target = page.getByRole("button", { name: /Benchmark 1(?!\d)/ }).first();
        await target.click();
        await page.waitForURL("**/*episodeId=ep1*");
        await page.locator('[data-studio-panel="script"]').waitFor();
    });
    await record("shots", async () => {
        await page.locator('[data-studio-workspace="shots"]').click();
        await page.locator('[data-studio-segment-board]').waitFor();
    });
    await record("completed", async () => {
        await page.locator('[data-studio-workspace="clips"]').click();
        await page.locator('[data-studio-panel="final"] [data-studio-thumb-index="0"]').waitFor();
        await page.waitForFunction(() => (document.querySelector('[data-studio-player] video')?.readyState ?? 0) >= 1);
    });
}
