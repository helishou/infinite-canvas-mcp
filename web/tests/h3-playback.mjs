import assert from "node:assert/strict";
import { chromium } from "playwright";
import path from "node:path";
import { createServer } from "vite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(path.join(tmpdir(), "h3-follow-"));
const files = new Map();
try {
    for (const [id, color, duration] of [["a", "darkcyan", 1.5], ["b", "magenta", 1.75]]) {
        const file = path.join(dir, id + ".webm");
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=" + color + ":s=320x180:r=8:d=" + duration,
            "-threads", "1", "-c:v", "libvpx", file]);
        files.set(id, readFileSync(file));
    }
} finally {
    rmSync(dir, { recursive: true });
}
assert.notDeepEqual(files.get("a"), files.get("b"));
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { entries: ["tests/h3-playback.html"] },
});
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    for (const mode of process.argv.slice(2).length ? process.argv.slice(2) : ["ready", "slow", "missing", "switch", "close"]) {
        const page = await browser.newPage({ viewport: { width: 1700, height: 1100 } });
        page.setDefaultTimeout(12_000);
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.addInitScript(() => {
            window.h3Events = [];
            for (const type of ["loadstart", "canplay", "playing", "ended", "error"]) document.addEventListener(type, event => {
                if (event.target instanceof HTMLVideoElement && event.target.closest(".minimax-player-stage")) window.h3Events.push([type, event.target.currentSrc]);
            }, true);
        });
        let release;
        const hold = new Promise(resolve => { release = resolve; });
        const media = [];
        await page.route("**/*", async route => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin !== origin) return route.fulfill({ status: 503, json: { ok: false } });
            const id = /^\/__h3_follow_([abc])__\.webm$/.exec(url.pathname)?.[1];
            if (!id) return route.continue();
            media.push(id);
            if (id === "b" && ["slow", "switch", "close"].includes(mode)) await hold;
            if (id === "b" && mode === "missing") return route.fulfill({ status: 404 });
            const body = files.get(id) || files.get("a");
            const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
            if (!range) return route.fulfill({ contentType: "video/webm", body });
            const from = Number(range[1]), to = Math.min(Number(range[2] || body.length - 1), body.length - 1);
            return route.fulfill({ status: 206, contentType: "video/webm", body: body.subarray(from, to + 1),
                headers: { "content-range": `bytes ${from}-${to}/${body.length}`, "accept-ranges": "bytes" },
            }).catch(error => { if (!["switch", "close"].includes(mode)) throw error; });
        });
        const evidence = () => page.evaluate(() => window.h3PlaybackEvidence());
        const waitEvent = (type, id) => page.waitForFunction(([type, id]) => window.h3Events.some(([event, src]) =>
            event === type && src.includes("follow_" + id)), [type, id]);
        const hasPlayed = () => page.evaluate(() => window.h3Events.filter(([type]) => type === "playing").map(([, src]) => new URL(src).pathname));
        try {
            await page.goto(origin + "/tests/h3-playback.html" + (mode === "missing" ? "?third" : ""));
            const playAll = page.getByTitle("连续播放全部 Clip", { exact: true });
            await waitEvent("canplay", "a");
            assert.deepEqual(await hasPlayed(), [], "mounting with a stale play token must not start a video");
            await playAll.click();
            await waitEvent("playing", "a");
            if (mode === "ready") await waitEvent("canplay", "b");
            await waitEvent("ended", "a");
            if (mode === "slow") {
                assert.deepEqual(await hasPlayed(), ["/__h3_follow_a__.webm"]);
                release();
            }
            if (mode === "switch" || mode === "close") {
                if (mode === "switch") {
                    await page.locator('.minimax-tl-clip[data-segment-id="formal-clip"]').click();
                    await page.waitForFunction(() => window.h3PlaybackEvidence().view.selectedSegmentId === "formal-clip");
                } else {
                    await page.getByRole("button", { name: "Close H3 test surface", exact: true }).click();
                    await playAll.waitFor({ state: "hidden" });
                    await page.getByRole("button", { name: "Reopen H3 test surface", exact: true }).click();
                    await playAll.waitFor();
                }
                release();
                await page.waitForFunction(id => [...document.querySelectorAll(".minimax-player-stage video")].some(v =>
                    v.controls && v.readyState >= 2 && v.currentSrc.includes("follow_" + id)), mode === "close" ? "b" : "a");
                await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                assert.deepEqual(await hasPlayed(), ["/__h3_follow_a__.webm"], "abandoned handoff must not start another video");
                const videos = await page.locator(".minimax-player-stage video").evaluateAll(nodes => nodes.map(v => v.paused));
                assert.ok(videos.length && videos.every(Boolean));
            } else if (mode === "missing") {
                await page.getByText("视频加载失败", { exact: true }).waitFor();
                assert.ok(media.includes("b"), "the selected next Clip is attempted");
                const stopped = await evidence();
                assert.equal(stopped.view.selectedSegmentId, "other-clip", "do not skip past an unavailable output");
                assert.equal(stopped.view.h3PlaybackAll, false);
                assert.deepEqual(await hasPlayed(), ["/__h3_follow_a__.webm"]);
            } else {
                await waitEvent("playing", "b");
                await waitEvent("ended", "b");
                assert.deepEqual(await hasPlayed(), ["/__h3_follow_a__.webm", "/__h3_follow_b__.webm"]);
                assert.equal((await page.evaluate(() => window.h3Events.filter(([type, src]) => type === "loadstart" && src.includes("follow_b")))).length, 1,
                    "the preloaded Clip must not reload when it becomes active");
                if (mode === "ready") {
                    await page.waitForFunction(() => !window.h3PlaybackEvidence().view.h3PlaybackAll);
                    await page.evaluate(() => { window.h3Events.length = 0; });
                    await playAll.click();
                    await waitEvent("playing", "a");
                    await waitEvent("playing", "b");
                }
            }
            const state = await evidence();
            assert.deepEqual(state.writes, [], "playback is window-local");
            assert.deepEqual(state.runs, []);
            assert.deepEqual(errors, []);
            console.log("H3 follow", mode, "pass");
        } catch (error) {
            console.error(mode, await evidence().catch(() => null), await page.evaluate(() => window.h3Events));
            throw error;
        } finally {
            release();
            await page.close();
        }
    }
} finally {
    await browser?.close();
    await server.close();
}
