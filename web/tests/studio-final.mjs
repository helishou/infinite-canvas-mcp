import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// node tests/studio-refresh.mjs --final [--dark]. Studio + StrictMode, synthetic HTTP only.
export async function checkStudioFinal(page, origin, theme) {
    const media = execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=5",
        "-c:v", "libvpx", "-threads", "1", "-f", "webm", "pipe:1",
    ]);
    const production = "/drama/episodes/ep0/production";
    const workflow = {};
    const concat = [];
    const source = {
        fps_num: 24, fps_den: 1,
        shots: [
            { id: "S1", story_order: 0, duration_frames: 48, action: "推门" },
            { id: "S2", story_order: 1, duration_frames: 72, action: "回头" },
        ],
        segments: [{ id: "A", shot_ids: ["S1"] }, { id: "B", shot_ids: ["S2"] }],
    };
    const clip = (targetId, duration, key) => ({
        id: "clip-" + targetId, productionClipProjection: { targetId }, duration,
        resultStorageKey: "video:" + key, status: "success",
    });
    const segments = [clip("B", 3, "second"), clip("OLD", 7, "legacy")];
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
        if (path.startsWith("/media/")) return route.fulfill({ contentType: "video/webm", body: media });
        return route.fallback();
    });
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.locator('[data-studio-workspace="clips"]').click();
    const panel = page.locator('[data-studio-panel="final"]');
    const rows = panel.locator("[data-studio-preview-action]");
    const compose = panel.locator("[data-studio-compose]");
    await rows.first().waitFor();
    await page.waitForFunction(() => document.querySelector("[data-studio-player] video")?.readyState >= 2);
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + theme + "-partial.png" });
    assert.equal(await compose.isDisabled(), true, "an obsolete Clip must not fill the missing first slot");
    assert.match(await panel.innerText(), /已生成 1\/2 段视频/);
    assert.doesNotMatch(await panel.locator("[data-studio-final-status]").innerText(), /全部段视频已生成/);
    assert.match(decodeURIComponent(await panel.locator("[data-studio-player] video").getAttribute("src")), /video:second/);
    assert.deepEqual(await rows.allTextContents(), ["回头"]);
    const note = panel.locator('[data-studio-shot-note="2"]');
    await note.fill("保留回头动作");
    await note.press("Enter");
    await panel.getByText("修改意见已保存", { exact: true }).waitFor();
    assert.deepEqual(workflow.finalReviewNotes.map(n => [n.shotId, n.videoKey, n.text]), [["S2:1", "video:second", "保留回头动作"]]);

    // Canvas order B, OLD, A. The current result can outlive its matching history row.
    segments.push({ ...clip("A", 2, "first"), results: [{ storageKey: "video:previous" }] });
    await page.reload();
    await panel.getByText(/已生成 2\/2 段视频/).waitFor();
    assert.equal(await compose.isEnabled(), true);
    const posted = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === production + "/ops");
    await compose.click();
    assert.equal((await posted).postDataJSON().ops[0].patch.finalResource.storageKey, "video:final");
    assert.deepEqual(concat.map(c => [c.videos, c.durations]), [[["video:first", "video:second"], [2, 3]]]);
    await page.waitForFunction(() => document.querySelector('video[data-studio-video="final"]')?.readyState >= 2);
    assert.deepEqual(await rows.allTextContents(), ["推门", "回头"]);
    assert.equal(await note.inputValue(), "保留回头动作");
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + theme + "-complete.png" });
    console.log(theme, "passed: missing segment, stale Clip exclusion, stable review notes and ordered manual composition");
}
