import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

// From web/: CHROMIUM_PATH=/usr/bin/chromium node tests/studio-dialogue-playback.mjs
// Real browser and playable synthetic media; all Backend responses are fixtures.
const dir = mkdtempSync(path.join(tmpdir(), "dialogue-playback-"));
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { entries: ["tests/studio-dialogue-playback.html"] },
});
let browser;
try {
    const file = path.join(dir, "original.webm");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=5",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:v", "libvpx", "-threads", "1", "-c:a", "libopus", file]);
    const media = readFileSync(file);
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage();
    await page.addInitScript(() => { window.__RUNTIME_CONFIG__ = { BACKEND_URL: location.origin }; });
    const methods = [], errors = [];
    let corruptFixture = false;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.pathname.endsWith("/dialogue-audit")) {
            methods.push(request.method());
            if (request.postDataJSON()?.entries && corruptFixture && request.postDataJSON().entries.length === 2) return route.fulfill({json:{ok:true,state:"unavailable",sourceHash:"draft-A",total:3,completed:0,segments:[
                {targetId:"clip-1",storageKey:"video:selected",plan:[],reason:"archive_changed"},
                {targetId:"clip-2",storageKey:"video:second",plan:[],reason:""},
                {targetId:"clip-3",storageKey:"",plan:[],reason:"missing_selection"}
            ]}});
            if (request.postDataJSON()?.entries && corruptFixture) {
                assert.deepEqual(request.postDataJSON().entries,[{targetId:"clip-2",storageKey:"video:second",generationLogId:""}]);
                return route.fulfill({json:{ok:true,state:"ready",sourceHash:"draft-A",total:3,completed:1,segments:[
                    {targetId:"clip-1",storageKey:"video:selected",plan:[],reason:"not_requested"},
                    {targetId:"clip-2",storageKey:"video:second",plan:[],report:{status:"matched",lines:[],note:""}},
                    {targetId:"clip-3",storageKey:"",plan:[],reason:"missing_selection"}
                ]}});
            }
            if (request.postDataJSON()?.entries) return route.fulfill({json:{ok:true,state:"ready",sourceHash:"draft-A",total:3,completed:2,segments:[
                {targetId:"clip-1",storageKey:"video:selected",plan:[],report:{status:"no_dialogue",lines:[],note:""}},
                {targetId:"clip-2",storageKey:"video:second",plan:[],report:{status:"review",lines:[],note:"疑似漏台词"}},
                {targetId:"clip-3",storageKey:"",plan:[],reason:"missing_selection"},
            ]}});
            return route.fulfill({ json: { ok: true, state: "unavailable", storageKey: "video:selected",
                sourceHash: "draft-A", message: "未找到本地 Whisper 模型，未启动转录",
                plan: [{ id: "later", text: "等到第二镜再走", expectedStart: null, expectedEnd: null, shotStart: 2, shotEnd: 3 }] } });
        }
        if (/\/media\/video:(selected|second)$/.test(decodeURIComponent(url.pathname))) {
            const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
            if (!range) return route.fulfill({ contentType: "video/webm", body: media });
            const start = +range[1], end = Math.min(range[2] ? +range[2] : media.length - 1, media.length - 1);
            return route.fulfill({ status: 206, contentType: "video/webm", body: media.subarray(start, end + 1),
                headers: { "content-range": "bytes " + start + "-" + end + "/" + media.length, "accept-ranges": "bytes" } });
        }
        return url.origin === origin && request.method() === "GET" ? route.continue() : route.abort();
    });
    await page.goto(origin + "/tests/studio-dialogue-playback.html");
    await page.getByRole("button", { name: "自动对白核对" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("未找到本地 Whisper 模型，未启动转录").waitFor();
    await dialog.getByText("等到第二镜再走").waitFor();
    const video = dialog.locator("video");
    await video.evaluate(el => el.readyState >= 1 || new Promise(resolve => el.addEventListener("loadedmetadata", resolve, { once: true })));
    await video.evaluate(el => {
        el.addEventListener("seeked", () => { el.dataset.firstSeek = String(el.currentTime); }, { once: true });
    });
    const listen = dialog.getByRole("button", { name: "复听", exact: true });
    assert.equal(await listen.isEnabled(), true, "an offline plan with a shot window must offer accessible playback");
    await listen.click();
    await page.waitForFunction(() => document.querySelector("video")?.dataset.firstSeek);
    const firstSeek = Number(await video.getAttribute("data-first-seek"));
    assert.ok(Math.abs(firstSeek - 1.75) < 0.12, "the second shot begins with context; no fallback to zero");
    await page.waitForFunction(() => {
        const el = document.querySelector("video");
        return el?.paused && Math.abs(el.currentTime - 3.25) < 0.1;
    }, null, { timeout: 7_000 });
    assert.deepEqual(methods, ["POST"], "playback must not queue more jobs or even poll when unavailable");
    await page.goto(origin + "/tests/studio-dialogue-playback.html?episode=1");
    await page.getByRole("button", { name: "自动对白核对", exact:true }).click();
    const batch = page.getByRole("dialog");
    await batch.getByText(/未核实 1 · 相符 0 · 疑点 1 · 无对白 1/).waitFor();
    await batch.getByLabel("仅看疑点和未核实").check();
    assert.equal(await batch.getByText(/无正式对白/).count(),0);
    const problem = batch.locator("li").filter({hasText:"第 2 段"});
    await problem.getByRole("button",{name:"定位本段",exact:true}).click();
    assert.equal(await page.locator("body").getAttribute("data-located-segment"),"clip-2");
    await batch.waitFor({state:"hidden"});
    assert.deepEqual(methods,["POST","POST"],"local locating must not queue generation or another audit");
    corruptFixture=true;
    await page.getByRole("button",{name:"自动对白核对",exact:true}).click();
    await batch.getByText(/归档字节已变化，旧核对失效/).waitFor();
    assert.equal(await batch.locator("video").count(),1);
    assert.match(await batch.locator("video").getAttribute("src"),/video%3Asecond|video:second/);
    await batch.getByRole("button",{name:"仅核对其余 1 段",exact:true}).click();
    await batch.getByText(/相符 1/).waitFor();
    assert.deepEqual(methods,["POST","POST","POST","POST"],"only explicit subset starts another audit");
    assert.deepEqual(errors, []);
    console.log("dialogue playback: non-zero seek, bounded stop, exact local repair navigation and no additional submission passed in Chromium");
} finally {
    await browser?.close();
    await server.close();
    rmSync(dir, { recursive: true });
}
