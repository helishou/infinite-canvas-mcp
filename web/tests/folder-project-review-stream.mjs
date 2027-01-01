import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "vite";
import { chromium } from "playwright";
import { initFolderProject } from "../../canvas-agent/dist/drama/folder-project.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "folder-review-stream-"));
const root = path.join(tmp, "project");
const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const folder = "episodes/ep";
const sceneFile = folder + "/scenes/review.json";
const selectionsFile = folder + "/selections.json";
const firstMedia = "media/videos/review-a.mp4";
const secondMedia = "media/videos/review-b.mp4";
const firstPath = path.join(root, firstMedia);
const secondPath = path.join(root, secondMedia);
const put = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
};
const sha = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const topLevelBoxes = file => {
    const data = fs.readFileSync(file), boxes = [];
    for (let offset = 0; offset + 8 <= data.length;) {
        let size = data.readUInt32BE(offset);
        const type = data.toString("ascii", offset + 4, offset + 8);
        if (size === 1) {
            if (offset + 16 > data.length) break;
            size = Number(data.readBigUInt64BE(offset + 8));
        } else if (size === 0) size = data.length - offset;
        if (size < 8 || offset + size > data.length) break;
        boxes.push(type); offset += size;
    }
    return boxes;
};
const makeMp4 = (output, frequency, color, duration = 3) => {
    const result = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=24:duration=${duration}, hue=h=${color}`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=44100:duration=${duration}`,
        "-shortest", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "27", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", output], { encoding: "utf8" });
    if (result.status !== 0) throw new Error("ffmpeg fixture creation failed: " + result.stderr);
};

let backend, vite, browser;
try {
    initFolderProject(root, { id: "review-stream-test", title: "Synthetic review stream" });
    fs.mkdirSync(path.dirname(firstPath), { recursive: true });
    makeMp4(firstPath, 440, 0);
    makeMp4(secondPath, 660, 90, 10);
    const boxes = topLevelBoxes(firstPath);
    assert.ok(boxes.indexOf("moov") >= 0 && boxes.indexOf("moov") < boxes.indexOf("mdat"), "faststart fixture keeps moov before mdat");
    const probe = spawnSync(process.env.FFPROBE_PATH || "ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", firstPath], { encoding: "utf8" });
    if (probe.status !== 0) throw new Error("ffprobe fixture check failed: " + probe.stderr);
    assert.match(probe.stdout, /audio/, "synthetic MP4 includes a real audio stream");

    put("project.json", { formatVersion: 1, id: "review-stream-test", title: "Synthetic review stream", episodes: ["ep"] });
    put(folder + "/episode.json", { id: "ep", title: "Synthetic MP4 review", scenes: ["review"], fps_num: 24, fps_den: 1 });
    put(folder + "/script.md", "synthetic playback fixture");
    put(folder + "/prompts/c1.md", "synthetic clip one");
    put(folder + "/prompts/c2.md", "synthetic clip two");
    put(folder + "/prompts/c3.md", "synthetic unavailable clip");
    put(folder + "/prompts/c4.md", "synthetic clip four");
    put(sceneFile, { id: "review", shots: [
        { id: "s1", duration: 3, characters: [], visual: "synthetic red chart" },
        { id: "s2", duration: 3, characters: [], visual: "synthetic red chart continued" },
        { id: "s3", duration: 3, characters: [], visual: "unavailable media slot" },
        { id: "s4", duration: 3, characters: [], visual: "synthetic blue chart" },
    ], clips: [
        { id: "c1", shotIds: ["s1"] }, { id: "c2", shotIds: ["s2"] },
        { id: "c3", shotIds: ["s3"] }, { id: "c4", shotIds: ["s4"] },
    ] });
    put(selectionsFile, { c1: { file: firstMedia }, c2: { file: firstMedia }, c4: { file: secondMedia } });

    backend = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
import express from "express";
import { registerFolderProjectRoutes } from "./src/server/folder-project-routes.ts";
const app=express();app.use(express.json());
app.use((req,res,next)=>{res.setHeader("Access-Control-Allow-Origin",req.headers.origin||"*");res.setHeader("Access-Control-Allow-Headers","Content-Type");res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");if(req.method==="OPTIONS")return res.sendStatus(204);next()});
const mediaRequests=[];
app.use((req,res,next)=>{if(req.path.includes("/folder-projects/")&&req.path.endsWith("/media")){const row={method:req.method,range:req.headers.range||null,url:req.originalUrl};res.on("finish",()=>mediaRequests.push({...row,status:res.statusCode,contentRange:res.getHeader("content-range")||null,contentLength:Number(res.getHeader("content-length")||0),cacheControl:res.getHeader("cache-control")||null,etag:res.getHeader("etag")||null}));}next()});
registerFolderProjectRoutes(app,{token:"fixture"});
app.get("/fixture-media-requests",(_req,res)=>res.json(mediaRequests));
const server=app.listen(0,"127.0.0.1",()=>console.log("PORT:"+server.address().port));
`], { cwd: path.resolve(import.meta.dirname, "../../backend"), stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise((resolve, reject) => {
        backend.stdout.on("data", data => { const match = String(data).match(/PORT:(\d+)/); if (match) resolve(match[1]); });
        backend.once("exit", code => reject(new Error("Backend fixture exited " + code)));
    });
    const backendUrl = "http://127.0.0.1:" + port;
    vite = await createServer({ root: path.resolve(import.meta.dirname, ".."), server: { port: 0, host: "127.0.0.1", hmr: false }, optimizeDeps: { entries: ["tests/folder-project.html"] } });
    await vite.listen();
    const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => console.error("browser page error:", error.message));
    const mediaResponses = [], refreshRevisions = [], postRequests = [];
    let openedRevision = "";
    page.on("request", request => { if (request.method() === "POST") postRequests.push(new URL(request.url()).pathname); });
    page.on("response", async response => {
        const request = response.request(), url = new URL(response.url());
        if (url.pathname.endsWith("/media")) mediaResponses.push({ status: response.status(), headers: response.headers(), range: (await request.allHeaders()).range || null, url: response.url() });
        if (request.method() === "POST" && url.pathname.endsWith("/folder-projects/open") && response.ok()) {
            try { openedRevision = (await response.json()).revision || ""; } catch {}
        }
        if (request.method() === "GET" && /^\/folder-projects\/[^/]+$/.test(url.pathname) && response.ok()) {
            try { const body = await response.json(); if (body.revision) refreshRevisions.push(body.revision); } catch {}
        }
    });
    await page.addInitScript(({ url, directory }) => {
        sessionStorage.setItem("backend-connection", JSON.stringify({ url, token: "fixture" }));
        localStorage.setItem("folder-project:recent", directory);
    }, { url: backendUrl, directory: root });
    await page.goto(origin + "/tests/folder-project.html");
    await page.getByRole("button", { name: "打开工程", exact: true }).click();
    try { await page.getByTestId("folder-opened").waitFor({ timeout: 10000 }); }
    catch (error) { console.error("folder open UI:", (await page.locator("body").innerText()).slice(0, 1600)); throw error; }
    await page.getByRole("button", { name: "1", exact: true }).click();
    await page.getByRole("button", { name: "连续预览当前分段", exact: true }).click();
    const review = page.getByTestId("folder-continuous-review");
    await review.waitFor();
    const video = review.getByTestId("folder-review-video");
    const modalOpenedAt = Date.now();
    await page.waitForFunction(() => { const v = document.querySelector('[data-testid="folder-review-video"]'); return v?.readyState >= 2; }, null, { timeout: 15000 });
    const firstBufferMs = Date.now() - modalOpenedAt;
    assert.equal(await video.getAttribute("preload"), "auto");
    assert.equal(await review.getByRole("button", { name: /第\s*3\s*段/ }).isDisabled(), true);
    const firstUrl = await video.getAttribute("src");
    const firstDigest = sha(firstPath);
    await page.waitForFunction(({ digest }) => performance.getEntriesByType("resource").some(row => row.name.includes(digest)), { digest: firstDigest }).catch(() => {});
    assert.ok(mediaResponses.some(row => row.status === 206 && row.range && row.headers["content-range"]?.startsWith("bytes ")), "browser uses HTTP byte ranges for MP4 review");
    assert.ok(mediaResponses.some(row => row.headers.etag === `"${firstDigest}"` && row.headers["cache-control"]?.includes("immutable")), "media response is version-bound and cacheable");

    await video.evaluate(v => { v.volume = 0.37; v.muted = false; v.playbackRate = 2; });
    const playRequestedAt = Date.now();
    await review.getByRole("button", { name: "播放本段", exact: true }).click();
    await page.waitForFunction(() => { const v = document.querySelector('[data-testid="folder-review-video"]'); return v?.currentTime > 0 && !v.paused; }, null, { timeout: 10000 });
    const firstPlayMs = Date.now() - playRequestedAt;
    await review.getByTestId("folder-review-current").filter({ hasText: /第\s*2\s*段/ }).waitFor({ timeout: 12000 });
    await page.waitForFunction(() => { const v = document.querySelector('[data-testid="folder-review-video"]'); return v?.currentTime > 0 && v.volume === 0.37 && v.playbackRate === 2 && !v.muted; }, null, { timeout: 12000 });
    await review.getByTestId("folder-review-current").filter({ hasText: /第\s*4\s*段/ }).waitFor({ timeout: 12000 });
    await page.waitForFunction(() => { const v = document.querySelector('[data-testid="folder-review-video"]'); return v?.currentTime > 0 && v.volume === 0.37 && v.playbackRate === 2 && !v.muted; }, null, { timeout: 12000 });

    await video.evaluate(v => v.pause());
    const pausedAt = await video.evaluate(v => v.currentTime);
    await page.waitForTimeout(200);
    assert.ok(Math.abs((await video.evaluate(v => v.currentTime)) - pausedAt) < 0.05, "pause holds current time");
    await review.getByRole("button", { name: "播放本段", exact: true }).click();
    await page.waitForFunction(() => { const v = document.querySelector('[data-testid="folder-review-video"]'); return v?.currentTime > 0 && !v.paused; });

    await review.getByRole("button", { name: /第\s*1\s*段/ }).click();
    await review.getByRole("button", { name: /第\s*4\s*段/ }).click();
    await review.getByTestId("folder-review-current").filter({ hasText: /第\s*4\s*段/ }).waitFor();
    assert.equal(await video.evaluate(v => v.paused), true, "manual fast switch leaves the chosen segment paused");

    const priorRevision = refreshRevisions.at(-1) || openedRevision;
    put(folder + "/prompts/c4.md", "background source update while media is playing");
    await review.getByRole("button", { name: "播放本段", exact: true }).click();
    await page.waitForFunction(() => { const v = document.querySelector('[data-testid="folder-review-video"]'); return v?.currentTime > 0 && !v.paused; });
    await video.evaluate(v => {
        const probe = { video: v, time: v.currentTime, loadstart: 0, seeking: 0 };
        v.addEventListener("loadstart", () => probe.loadstart++);
        v.addEventListener("seeking", () => probe.seeking++);
        window.__reviewVideoProbe = probe;
    });
    const until = Date.now() + 9000;
    while (!refreshRevisions.some(revision => revision !== priorRevision) && Date.now() < until) await page.waitForTimeout(100);
    assert.ok(refreshRevisions.some(revision => revision !== priorRevision), "background authoring refresh observed the source revision");
    const afterUpdate = await video.evaluate(v => ({ sameNode: v === window.__reviewVideoProbe.video, timeBefore: window.__reviewVideoProbe.time,
        time: v.currentTime, paused: v.paused, src: v.currentSrc, loadstart: window.__reviewVideoProbe.loadstart, seeking: window.__reviewVideoProbe.seeking }));
    assert.equal(afterUpdate.sameNode, true, "background refresh does not replace the active video element");
    assert.ok(afterUpdate.time > afterUpdate.timeBefore && !afterUpdate.paused && afterUpdate.src, "background refresh does not reset playback");
    assert.equal(afterUpdate.loadstart, 0, "background refresh does not reload the media source");
    assert.equal(afterUpdate.seeking, 0, "background refresh does not seek the player");

    const earlyStats = await (await fetch(backendUrl + "/fixture-media-requests")).json();
    const firstFileRequests = earlyStats.filter(row => new URL(row.url, backendUrl).searchParams.get("file") === firstMedia && row.status === 206);
    assert.equal(firstFileRequests.length, 1, "reusing the same selected media across adjacent Clips does not redownload it");
    const oldUrl = new URL(firstUrl, origin);
    const oldResponse = await fetch(oldUrl, { headers: { range: "bytes=0-15" }, cache: "no-store" });
    assert.equal(oldResponse.status, 206);
    const replacement = path.join(tmp, "replacement.mp4");
    makeMp4(replacement, 880, 180);
    fs.copyFileSync(replacement, firstPath);
    const staleResponse = await fetch(oldUrl, { headers: { range: "bytes=0-15" }, cache: "no-store" });
    assert.equal(staleResponse.status, 404, "old media URL cannot serve replaced bytes");

    const statsResponse = await fetch(backendUrl + "/fixture-media-requests");
    const serverRequests = await statsResponse.json();
    assert.ok(serverRequests.some(row => row.status === 206 && row.contentRange?.startsWith("bytes ") && row.etag), "server observed ranged 206 responses with stable validators");
    const generationRequests = postRequests.filter(route => /\/(?:run|batch-run|production-start|compose)$/.test(route));
    assert.deepEqual(generationRequests, [], "review does not submit generation or composition");
    console.log(JSON.stringify({
        result: "PASS synthetic MP4 review stream",
        mp4Bytes: fs.statSync(secondPath).size,
        firstBufferMs,
        firstPlayMs,
        topLevelBoxes: boxes,
        browserMediaResponses: mediaResponses.map(row => ({ status: row.status, range: row.range, contentRange: row.headers["content-range"] || null, bytes: Number(row.headers["content-length"] || 0), etag: row.headers.etag || null, cacheControl: row.headers["cache-control"] || null })),
        serverMediaRequests: serverRequests,
        backgroundPlaybackStable: afterUpdate.sameNode && afterUpdate.time > 0 && !afterUpdate.paused,
        staleUrlStatus: staleResponse.status,
        generationRequests: generationRequests.length,
    }));
} finally {
    await browser?.close();
    await vite?.close();
    if (backend?.exitCode === null) {
        const exited = once(backend, "exit"); backend.kill(); await exited.catch(() => {});
    }
    fs.rmSync(tmp, { recursive: true, force: true });
}
