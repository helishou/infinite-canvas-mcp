import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// node tests/studio-refresh.mjs --media-perf [--dark]
// Full Studio under StrictMode. Synthetic HTTP only. Routing disables HTTP caching;
// counts intentionally include repeat reads on remount. CDP durations are diagnostic.
export async function checkStudioMedia(page, origin, theme) {
    const count = 120;
    const shots = Array.from({ length: count * 3 }, (_, i) => ({
        id: "S" + i, story_order: i, visual: "画面 " + i, duration_frames: 48, imagePrompt: "起幅画面 " + i,
        camera: { framing: "CU", movement: "缓推" }, dialogues: [{ speaker: "人物", text: "对白 " + i }],
    }));
    const segments = Array.from({ length: count }, (_, i) => ({
        id: "A" + i, shot_ids: shots.slice(i * 3, i * 3 + 3).map(s => s.id), title: "视频段 " + i,
    }));
    const source = { fps_num: 24, fps_den: 1, shots, segments };
    const clips = segments.map((s, i) => ({
        id: "clip-" + i, productionClipProjection: { targetId: s.id }, duration: 6,
        resultStorageKey: "video:clip-" + i, status: "success", prompt: "已准备好",
        tailFrameContinuation: true, tailFrameAnchor: { storageKey: "image:tail-" + i },
        referenceBindings: [
            { id: "actor", label: "图 1", storageKey: "image:actor-" + i },
            { id: "scene", label: "图 2", storageKey: "image:scene-" + i },
            { id: "motion", label: "视频", storageKey: "video:motion-" + i },
            { id: "voice", label: "音频", storageKey: "audio:voice-" + i },
        ],
    }));
    const workflow = { finalResource: { storageKey: "video:final" } };
    const reads = [];
    const fixture = args => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=darkcyan:s=320x180:r=4:d=" + shots.length * 2, "-threads", "1", ...args]);
    const image = fixture(["-frames:v", "1", "-c:v", "libwebp", "-f", "image2pipe", "pipe:1"]);
    const audio = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=1", "-f", "wav", "pipe:1"]);
    const dir = mkdtempSync(path.join(tmpdir(), "studio-media-"));
    let video;
    try {
        const file = path.join(dir, "final.webm");
        fixture(["-c:v", "libvpx", file]);
        video = readFileSync(file);
    } finally {
        rmSync(dir, { recursive: true });
    }
    await page.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/drama/episodes/ep0") return route.fulfill({ json: {
            ok: true, canvas: { nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: clips } }] },
        } });
        if (url.pathname === "/drama/episodes/ep0/production") return route.fulfill({ json: { ok: true, production: {
            episodeId: "ep0", revision: 1, draft: { director: { source, workflow } },
        } } });
        if (url.pathname === "/drama/episodes/ep0/production/ops" && request.method() === "POST") {
            const [op] = request.postDataJSON().ops;
            assert.equal(op.type, "set_director_workflow");
            Object.assign(workflow, op.patch);
            return route.fulfill({ json: { ok: true } });
        }
        if (url.pathname.startsWith("/media/")) {
            const key = decodeURIComponent(url.pathname.slice(7));
            const kind = url.searchParams.has("poster") ? "poster" : url.searchParams.has("w") ? "thumb" : key.split(":")[0];
            reads.push({ kind, key, resource: request.resourceType() });
            if (kind === "video") {
                // Match the media route: Chromium cannot reliably seek a long non-range HTTP response.
                const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
                const start = Number(range?.[1] || 0), end = Math.min(Number(range?.[2] || video.length - 1), video.length - 1);
                const headers = { "accept-ranges": "bytes" };
                if (range) headers["content-range"] = `bytes ${start}-${end}/${video.length}`;
                return route.fulfill({ status: range ? 206 : 200, headers, contentType: "video/webm", body: video.subarray(start, end + 1) });
            }
            if (kind === "audio") return route.fulfill({ contentType: "audio/wav", body: audio });
            return route.fulfill({ contentType: "image/webp", body: image });
        }
        return route.fallback();
    });
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
    const measure = async (step, action) => {
        const before = await metrics(), at = reads.length;
        await action();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const after = await metrics(), events = reads.slice(at);
        const byKind = Object.fromEntries(["poster", "thumb", "image", "video", "audio"].map(kind => [kind, events.filter(r => r.kind === kind).length]));
        const ms = name => Math.round((after[name] - before[name]) * 1000);
        console.log(theme, step, JSON.stringify({ ...byKind, scriptMs: ms("ScriptDuration"), layoutMs: ms("LayoutDuration"), taskMs: ms("TaskDuration") }));
        return events;
    };
    const open = tab => page.locator('[data-studio-workspace="' + tab + '"]').click();
    const board = async () => {
        await open("shots");
        await page.waitForFunction(() => document.querySelector("[data-studio-segment-refs] img")?.naturalWidth > 0);
        assert.equal(await page.locator("[data-studio-segment-board] [data-segment]").count(), count);
    };
    const initial = await measure("board", board);
    const stillsOnly = events => assert.deepEqual(events.filter(r => !["poster", "thumb"].includes(r.kind)), []);
    stillsOnly(initial);
    assert.ok(initial.some(r => r.key === "image:actor-0"));
    assert.ok(initial.some(r => r.key === "video:clip-0"));
    assert.ok(initial.length < count && !initial.some(r => r.key === "video:clip-" + (count - 1)));
    const scrolled = await measure("boardScroll", async () => {
        await page.locator("[data-studio-segment-board] [data-segment]").last().scrollIntoViewIfNeeded();
        await page.waitForFunction(() => document.querySelector("[data-segment]:last-child [data-studio-card-first-frame-thumb]")?.naturalWidth > 0);
    });
    stillsOnly(scrolled);
    assert.ok(scrolled.some(r => r.key === "image:tail-" + (count - 2)));
    const final = async () => {
        await open("clips");
        await page.waitForFunction(() => document.querySelector("[data-studio-player] video")?.readyState >= 2 &&
            document.querySelector('[data-studio-thumb-index="0"] img')?.naturalWidth > 0);
        assert.equal(await page.locator("[data-studio-preview-row]").count(), shots.length);
    };
    const finalReads = await measure("final", final);
    assert.deepEqual([...new Set(finalReads.filter(r => r.kind === "video").map(r => r.key))], ["video:clip-0"]);
    assert.ok(finalReads.filter(r => r.kind === "poster").length < count);
    // Continue measuring the existing full-file review separately.
    await page.locator("[data-studio-preview-source-toggle]").click();
    await page.waitForFunction(()=>document.querySelector('video[data-studio-video="final"]')?.readyState>=2);
    await measure("play2s", async () => {
        const video = page.locator("[data-studio-player] video");
        await video.evaluate(v => v.play());
        await page.waitForFunction(() => document.querySelector('[data-studio-thumb-index="1"]').closest("[data-studio-preview-row]").dataset.active === "true");
        await video.evaluate(v => v.pause());
    });
    const active = n => page.locator('[data-studio-preview-row][data-active="true"] [data-studio-shot-note="' + n + '"]');
    await active(2).waitFor();
    assert.match(await page.locator("[data-studio-preview-shot]").innerText(), /分镜 2 /);
    await page.waitForFunction(() => document.querySelector("[data-studio-preview-list]").scrollTop > 0);
    const note = page.locator('[data-studio-shot-note="2"]');
    await measure("type", async () => {
        await note.pressSequentially("keep-this-take");
        assert.equal(await note.inputValue(), "keep-this-take");
    });
    await note.press("Enter");
    await page.getByText("修改意见已保存", { exact: true }).waitFor();
    assert.deepEqual(workflow.finalReviewNotes.map(n => [n.shotId, n.videoKey, n.text]), [["S1:1", "video:clip-0", "keep-this-take"]]);
    await measure("finalScroll", async () => {
        await page.locator("[data-studio-preview-list]").hover();
        await page.mouse.wheel(0, 40000);
        await page.waitForFunction(() => document.querySelector("[data-studio-preview-row]:last-child img")?.naturalWidth > 0);
    });
    const revisit = await measure("boardAgain", board);
    stillsOnly(revisit);
    await page.locator("[data-studio-segment-cover]").first().click();
    await page.waitForFunction(() => document.querySelector("[data-studio-seg-player]")?.readyState >= 2);
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    const chips = page.locator("[data-studio-ref-chip]");
    await chips.first().waitFor();
    assert.ok(!reads.some(r => r.key.startsWith("video:motion-") || r.kind === "audio"));
    for (const [label, tag, key] of [["视频", "video", "video:motion-0"], ["音频", "audio", "audio:voice-0"]]) {
        await chips.filter({ hasText: label }).click();
        await page.waitForFunction(tag => document.querySelector("[data-studio-ref-preview-modal] " + tag)?.readyState >= 1, tag);
        assert.ok(reads.some(r => r.key === key && r.resource === "media"));
        await page.locator("[data-studio-ref-preview-modal]").getByText("关闭", { exact: true }).click();
        await page.locator("[data-studio-ref-preview-modal] " + tag).waitFor({ state: "detached" });
    }
    await chips.first().dblclick();
    const preview = page.locator("[data-studio-ref-preview-modal]");
    await preview.locator("img").waitFor();
    const src = await preview.locator("img").getAttribute("src");
    assert.match(decodeURIComponent(src), /image:actor-0/);
    assert.ok(!new URL(src, origin).searchParams.has("w"));
    await preview.getByText("关闭", { exact: true }).click();
    await preview.waitFor({ state: "detached" });
    await page.locator("[data-studio-segment-editor]").getByText("关闭", { exact: true }).click();
    await page.locator("[data-studio-seg-player]").waitFor({ state: "detached" });
    await measure("finalAgain", final);
    assert.equal(await note.inputValue(), "keep-this-take");
    // The current player, row refs and handlers must still agree after re-entering Final.
    await page.locator('[data-studio-thumb-index="1"]').click();
    await active(2).waitFor();
    await note.press("ArrowDown");
    await active(3).waitFor();
    assert.ok(await active(3).evaluate(input => input === document.activeElement));
    const seeked = seconds => page.waitForFunction(target => {
        const video = document.querySelector("[data-studio-player] video");
        return !video.seeking && Math.abs(video.currentTime - target) < 0.05;
    }, seconds);
    await seeked(4);
    await page.keyboard.press("ArrowRight");
    await seeked(7);
    await page.keyboard.press("ArrowLeft");
    await seeked(4);
    await page.keyboard.press("ArrowUp");
    await seeked(2);
    await active(2).waitFor();
    assert.ok(await note.evaluate(input => input === document.activeElement));
    assert.equal(await note.inputValue(), "keep-this-take");
    console.log({ initial: initial.length, revisit: revisit.length });
}
