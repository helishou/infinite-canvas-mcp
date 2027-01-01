import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

// node tests/studio-refresh.mjs --final-covers [--dark]
export async function checkFinalCovers(page, origin, theme) {
    const fixture = args => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=20", "-threads", "1", ...args]);
    const dir = mkdtempSync(path.join(tmpdir(), "studio-final-covers-"));
    let media;
    try {
        const file = path.join(dir, "final.webm");
        fixture(["-c:v", "libvpx", file]);
        media = readFileSync(file);
    } finally {
        rmSync(dir, { recursive: true });
    }
    const image = fixture(["-frames:v", "1", "-c:v", "libwebp", "-f", "image2pipe", "pipe:1"]);
    const nums = Array.from({ length: 44 }, (_, i) => i);
    const shots = nums.map(i => ({ id: "S" + i, story_order: i + 6, visual: "画面 " + i, duration_frames: 48 }));
    const segments = Array.from({ length: 14 }, (_, i) => ({
        id: "A" + i, shot_ids: shots.slice(i * 3, i === 13 ? undefined : i * 3 + 3).map(s => s.id),
    }));
    const source = { fps_num: 24, fps_den: 1, shots, segments };
    const clips = segments.map((s, i) => ({
        id: "clip-" + i, productionClipProjection: { targetId: s.id }, duration: s.shot_ids.length * 2,
        resultStorageKey: "video:clip-" + i, status: "success",
    }));
    const reads = [];
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.pathname === "/drama/episodes/ep0") return route.fulfill({ json: {
            ok: true, canvas: { nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: clips } }] },
        } });
        if (url.pathname === "/drama/episodes/ep0/production") return route.fulfill({ json: { ok: true, production: {
            episodeId: "ep0", revision: 1, draft: { director: { source, workflow: {
                finalResource: { storageKey: "video:final" },
                finalReviewNotes: [{ shotId: "S0:0", no: 7, text: "保留已有批注", videoKey: "video:clip-0" }],
            } } },
        } } });
        if (url.pathname.startsWith("/media/")) {
            const key = decodeURIComponent(url.pathname.slice(7));
            const at = url.searchParams.get("at");
            if (url.searchParams.has("poster")) {
                reads.push({ key, at, kind: "poster" });
                if (at === "4120" && key === "video:clip-0") return route.fulfill({ status: 404 });
                return route.fulfill({ contentType: "image/webp", body: image });
            }
            // The request carries the workspace where the browser initiated it,
            // even if the Playwright route handler runs after switching workspaces.
            const referer = route.request().headers().referer;
            const workspace = referer ? new URL(referer).searchParams.get("workspace") : null;
            reads.push({ key, kind: "video", workspace });
            const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || "");
            if (!range) return route.fulfill({ contentType: "video/webm", body: media });
            const start = Number(range[1]), end = Math.min(Number(range[2] || media.length - 1), media.length - 1);
            return route.fulfill({
                status: 206, contentType: "video/webm", body: media.subarray(start, end + 1),
                headers: { "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${media.length}` },
            });
        }
        return route.fallback();
    });
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.locator('[data-studio-workspace="shots"]').click();
    const boardRows = page.locator("[data-studio-segment-shots] b");
    await boardRows.first().waitFor();
    assert.deepEqual((await boardRows.allTextContents()).slice(0, 6), ["1", "2", "3", "4", "5", "6"]);
    // Late storyboard metadata may arrive after this cutoff; its original
    // workspace is still in the request. Do not exclude unclassified requests.
    const finalReadStart = reads.length;
    await page.locator('[data-studio-workspace="clips"]').click();
    const final = page.locator('[data-studio-panel="final"]');
    const row = n => final.locator('[data-studio-thumb-index="' + n + '"]');
    await row(0).waitFor();
    assert.deepEqual(await final.locator('[data-studio-preview-row] > :first-child').allTextContents(), nums.map(i => String(i + 1)));
    assert.equal(await final.locator('[data-studio-shot-note="1"]').inputValue(), "保留已有批注");
    assert.equal(await final.locator('[data-studio-thumb-index]').count(), 44);
    await page.waitForFunction(() => document.querySelector('[data-studio-thumb-index="0"] img')?.naturalWidth > 0);
    await row(2).getByText("暂无画面").waitFor();
    await page.waitForFunction(() => document.querySelector("[data-studio-player] video[data-studio-video]")?.readyState >= 2);
    assert.equal(await final.locator("video").count(), 1);
    assert.equal(await final.locator("[data-studio-segment-resolution-probe]").count(), 0);
    const finalVideoSources = [...new Set(reads.slice(finalReadStart)
        .filter(r => r.kind === "video" && r.workspace !== "shots").map(r => r.key))];
    assert.deepEqual(finalVideoSources, ["video:clip-0"]);
    // Historical full-file preview is still accessible, but does not load until chosen.
    await final.locator("[data-studio-preview-source-toggle]").click();
    await page.waitForFunction(()=>document.querySelector('video[data-studio-video="final"]')?.readyState>=2);
    await page.waitForFunction(()=>document.querySelector('video[data-studio-video="final"]')?.poster.includes("video%3Afinal"));
    assert.ok(reads.some(r => r.kind === "poster" && r.key === "video:final"));
    assert.ok(reads.some(r => r.kind === "poster" && r.key === "video:clip-0" && r.at === "2120"));
    assert.equal(await row(43).locator("img").count(), 0);
    const initial = reads.filter(r => r.kind === "poster").length;
    assert.ok(initial < 45);
    await final.locator("[data-studio-preview-row]").nth(1).press("Enter");
    try {
        await page.waitForFunction(() => (document.querySelector("[data-studio-player] video[data-studio-video]")?.currentTime ?? 0) > 0.2);
    } catch (error) {
        console.error("Final seek diagnostics",await page.locator("[data-studio-player]").evaluate(el=>Array.from(el.querySelectorAll("video")).map(v=>({src:v.getAttribute("src"),active:v.dataset.studioVideo,time:v.currentTime,duration:v.duration,ready:v.readyState,paused:v.paused,seekable:Array.from({length:v.seekable.length},(_,i)=>[v.seekable.start(i),v.seekable.end(i)])}))));
        throw error;
    }
    const follow = final.locator("[data-studio-preview-follow]");
    const list = final.locator("[data-studio-preview-list]");
    const checkAligned = () => page.waitForFunction(() => {
        const list = document.querySelector("[data-studio-preview-list]");
        const row = list?.querySelector('[data-studio-preview-row][data-active="true"]');
        const header = list?.firstElementChild;
        if (!row || !header) return false;
        const expected = Math.max(0, Math.min(list.scrollHeight - list.clientHeight,
            row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - header.getBoundingClientRect().height));
        return Math.abs(list.scrollTop - expected) < 2;
    }, null, { timeout: 6_000 });
    await list.hover();
    await page.mouse.wheel(0, 9_000);
    await page.waitForFunction(() => document.querySelector("[data-studio-preview-list]")?.scrollTop > 500);
    await follow.getByText("跟随播放 关").waitFor();
    await follow.click();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(await follow.innerText(), /跟随播放 开/, "the follow button must not turn itself off when the playhead is far away");
    await checkAligned();
    assert.equal(await follow.getAttribute("aria-pressed"), "true");
    const video = final.locator("video[data-studio-video]");
    await video.evaluate(el => { el.currentTime = 12; });
    await page.waitForFunction(() => {
        const video = document.querySelector("[data-studio-player] video[data-studio-video]");
        const index = document.querySelector('[data-studio-preview-row][data-active="true"] [data-studio-thumb-index]');
        return !video?.seeking && Math.abs(video?.currentTime - 12) < 0.1 && Number(index?.dataset.studioThumbIndex) > 20;
    }, null, { timeout: 8_000 });
    await checkAligned();
    await follow.getByText("跟随播放 开").waitFor();
    await list.evaluate(el => el.scrollBy({ top: -250, behavior: "instant" }));
    await follow.getByText("跟随播放 关").waitFor({ timeout: 6_000 });
    assert.equal(await follow.getAttribute("aria-pressed"), "false");
    await follow.click();
    await checkAligned();
    await follow.getByText("跟随播放 开").waitFor();
    await row(43).scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('[data-studio-thumb-index="43"] img')?.naturalWidth > 0);
    assert.equal(await final.locator("video[data-studio-video]").count(), 1);
    assert.ok(await final.locator("video").count()<=2);
    console.log(theme, { shots: 44, initialPosterRequests: initial, uniqueVideoSources: finalVideoSources.length, seek: "pass", lazyScroll: "pass", follow: "pass" });
}
