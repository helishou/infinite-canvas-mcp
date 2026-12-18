import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// node tests/studio-refresh.mjs --final [--dark]. Studio + StrictMode, synthetic HTTP only.
export async function checkStudioFinal(page, origin, theme) {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-final-shots-"));
    let media;
    try {
        const file = path.join(dir, "clip.webm");
        // Use a seekable file rather than a pipe, so WebM writes its 5s duration into the header.
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=5",
            "-c:v", "libvpx", "-threads", "1", file]);
        media = readFileSync(file);
    } finally {
        rmSync(dir, { recursive: true });
    }
    const production = "/drama/episodes/ep0/production";
    const workflow = {};
    const concat = [];
    const source = {
        fps_num: 24, fps_den: 1,
        shots: [
            { id: "S1", story_order: 6, duration_frames: 24, action: "推门" },
            { id: "S2", story_order: 7, duration_frames: 24, action: "进屋" },
            { id: "S3", story_order: 8, duration_frames: 48, action: "等候" },
            { id: "S4", story_order: 10, duration_frames: 24, action: "转身" },
            { id: "S5", story_order: 11, duration_frames: 72, action: "回头" },
        ],
        segments: [{ id: "A", shot_ids: ["S1", "S2"] }, { id: "B", shot_ids: ["S3"] }, { id: "C", shot_ids: ["S4", "S5"] }],
    };
    const clip = (targetId, duration, key) => ({
        id: "clip-" + targetId, productionClipProjection: { targetId }, duration,
        resultStorageKey: "video:" + key, status: "success",
    });
    const segments = [clip("C", 4, "third"), clip("OLD", 7, "legacy"), clip("A", 2, "first")];
    await page.route("**/*", async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === "/drama/episodes/ep0") return route.fulfill({ json: {
            ok: true, canvas: { nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments } }] },
        } });
        if (path === production) return route.fulfill({ json: { ok: true, production: {
            episodeId: "ep0", revision: 1, draft: { director: { source, workflow } },
        } } });
        if (path === production + "/ops" && request.method() === "POST") {
            const [op] = request.postDataJSON().ops;
            assert.equal(op.type, "set_director_workflow");
            Object.assign(workflow, op.patch);
            return route.fulfill({ json: { ok: true } });
        }
        if (path === "/agent/video-concat/tasks" && request.method() === "POST") {
            concat.push(request.postDataJSON());
            return route.fulfill({ json: { ok: true, task: { id: "concat" } } });
        }
        if (path === "/agent/runtime/tasks/concat") return route.fulfill({ json: {
            ok: true, task: { id: "concat", status: "succeeded", result: { media: { url: "/media/video:final", storageKey: "video:final" } } },
        } });
        if (path.startsWith("/media/")) {
            const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
            if (!range) return route.fulfill({ contentType: "video/webm", body: media });
            const start = Number(range[1]), end = Math.min(Number(range[2] || media.length - 1), media.length - 1);
            return route.fulfill({
                status: 206, contentType: "video/webm", body: media.subarray(start, end + 1),
                headers: { "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${media.length}` },
            });
        }
        return route.fallback();
    });
    await page.setViewportSize({ width: 1366, height: 768 });
    const route = process.argv.includes("--final-entry") ? "/drama-studio" : "/tests/studio-refresh.html";
    await page.goto(origin + route + "?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor().catch(async error => {
        throw new Error(`Studio startup: ${(await page.locator("body").innerText()).slice(0, 1000)}`, { cause: error });
    });
    await page.locator('[data-studio-workspace="clips"]').click();
    const panel = page.locator('[data-studio-panel="final"]');
    const rows = panel.locator("[data-studio-preview-action]");
    const row = number => panel.locator("[data-studio-preview-row]").nth(number - 1);
    const compose = panel.locator("[data-studio-compose]");
    const video = panel.locator("[data-studio-player] video");
    const previous = panel.locator("[data-studio-prev-shot]");
    const next = panel.locator("[data-studio-next-shot]");
    const expectShot = (no, key, seconds) => page.waitForFunction(({ no, key, seconds }) => {
        const video = document.querySelector("[data-studio-player] video");
        const active = document.querySelector('[data-studio-preview-row][data-active="true"]');
        return !!video && video.readyState >= 2 && !video.seeking && decodeURIComponent(new URL(video.currentSrc).pathname).endsWith(key)
            && active?.firstElementChild?.textContent === String(no) && Math.abs(video.currentTime - seconds) < 0.1;
    }, { no, key, seconds }, { timeout: 10_000 }).catch(async error => {
        const state = await video.evaluate(el => ({ src: el.currentSrc, time: el.currentTime, duration: el.duration, ready: el.readyState, seeking: el.seeking }));
        throw new Error(`Expected shot ${no} on ${key} at ${seconds}s; got ${JSON.stringify(state)} (HUD ${await panel.locator("[data-studio-preview-shot]").textContent()})`, { cause: error });
    });
    await rows.first().waitFor();
    assert.deepEqual(await rows.allTextContents(), ["推门", "进屋", "等候", "转身", "回头"]);
    await expectShot(1, "video:first", 0);
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + theme + "-partial.png" });
    assert.equal(await compose.isDisabled(), true, "an obsolete Clip must not fill the missing slot");
    assert.match(await panel.innerText(), /已生成 2\/3 段视频/);
    assert.doesNotMatch(await panel.locator("[data-studio-final-status]").innerText(), /全部段视频已生成/);
    assert.equal(await previous.isDisabled(), true);
    assert.equal(await row(3).getAttribute("data-playable"), "false");
    await row(3).getByText("尚无视频").click();
    await expectShot(1, "video:first", 0);
    // Archive durations (2s and 4s) differ from the mock videos (5s). Seeking waits for target metadata.
    await row(5).locator("[data-studio-preview-action]").click();
    await expectShot(5, "video:third", 1.25);
    assert.equal(await next.isDisabled(), true);
    assert.equal(await panel.locator("[data-studio-preview-follow]").getAttribute("aria-pressed"), "true");
    const download = panel.getByRole("button", { name: "下载当前片段" });
    await page.evaluate(() => { window.open = url => { window.lastClipDownload = url; return null; }; });
    await download.click();
    assert.match(decodeURIComponent(await page.evaluate(() => window.lastClipDownload)), /video:third\?/);
    await previous.click();
    await expectShot(4, "video:third", 0);
    await previous.click();
    await expectShot(2, "video:first", 2.5);
    await next.click();
    await expectShot(4, "video:third", 0);
    const note = panel.locator('[data-studio-shot-note="5"]');
    const missingNote = panel.locator('[data-studio-shot-note="3"]');
    await missingNote.fill("预留这个动作");
    await missingNote.press("Enter");
    await panel.getByText("修改意见已保存", { exact: true }).waitFor();
    await note.fill("保留回头动作");
    await note.press("Enter");
    await panel.getByText("修改意见已保存", { exact: true }).waitFor();
    assert.deepEqual(workflow.finalReviewNotes.map(n => [n.shotId, n.videoKey, n.text]), [
        ["S3:2", undefined, "预留这个动作"], ["S5:4", "video:third", "保留回头动作"],
    ]);

    // Canvas order C, OLD, A, B. The current result can outlive its matching history row.
    segments.push({ ...clip("B", 2, "second"), results: [{ storageKey: "video:previous" }] });
    await page.reload();
    await panel.getByText(/已生成 3\/3 段视频/).waitFor();
    assert.equal(await compose.isEnabled(), true);
    const posted = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === production + "/ops");
    await compose.click();
    assert.equal((await posted).postDataJSON().ops[0].patch.finalResource.storageKey, "video:final");
    assert.deepEqual(concat.map(c => [c.videos, c.durations]), [[["video:first", "video:second", "video:third"], [2, 2, 4]]]);
    await page.waitForFunction(() => document.querySelector('video[data-studio-video="final"]')?.readyState >= 2);
    assert.deepEqual(await rows.allTextContents(), ["推门", "进屋", "等候", "转身", "回头"]);
    assert.equal(await note.inputValue(), "保留回头动作");
    assert.equal(await missingNote.inputValue(), "预留这个动作");
    // The same shot seeks the completed video, not the source Clip: (2 + 2 + 1) / 8 * 5s.
    await row(5).press("Enter");
    await expectShot(5, "video:final", 3.125);
    await video.evaluate(el => { el.currentTime = 0.001; });
    await expectShot(1, "video:final", 0);
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + theme + "-complete.png" });
    console.log(theme, "passed: full shot list, missing video, cross-Clip seek/navigation/download, stable review notes, ordered composition and final seek");
}
