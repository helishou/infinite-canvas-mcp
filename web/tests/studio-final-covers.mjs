import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// node tests/studio-refresh.mjs --final-covers [--dark]
export async function checkFinalCovers(page, origin, theme) {
    const fixture = args => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=20", "-threads", "1", ...args]);
    const media = fixture(["-c:v", "libvpx", "-f", "webm", "pipe:1"]);
    const image = fixture(["-frames:v", "1", "-c:v", "libwebp", "-f", "image2pipe", "pipe:1"]);
    const nums = Array.from({ length: 44 }, (_, i) => i);
    const shots = nums.map(i => ({ id: "S" + i, story_order: i, visual: "画面 " + i, duration_frames: 48 }));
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
            episodeId: "ep0", revision: 1, draft: { director: { source, workflow: { finalResource: { storageKey: "video:final" } } } },
        } } });
        if (url.pathname.startsWith("/media/")) {
            const key = decodeURIComponent(url.pathname.slice(7));
            const at = url.searchParams.get("at");
            if (url.searchParams.has("poster")) {
                reads.push({ key, at, kind: "poster" });
                if (at === "4120" && key === "video:clip-0") return route.fulfill({ status: 404 });
                return route.fulfill({ contentType: "image/webp", body: image });
            }
            reads.push({ key, kind: "video" });
            return route.fulfill({ contentType: "video/webm", body: media });
        }
        return route.fallback();
    });
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.locator('[data-studio-workspace="clips"]').click();
    const final = page.locator('[data-studio-panel="final"]');
    const row = n => final.locator('[data-studio-thumb-index="' + n + '"]');
    await row(0).waitFor();
    assert.equal(await final.locator('[data-studio-thumb-index]').count(), 44);
    await page.waitForFunction(() => document.querySelector('[data-studio-thumb-index="0"] img')?.naturalWidth > 0);
    await row(2).getByText("暂无画面").waitFor();
    await page.waitForFunction(() => document.querySelector("[data-studio-player] video")?.readyState >= 2);
    assert.equal(await final.locator("video").count(), 1);
    assert.deepEqual([...new Set(reads.filter(r => r.kind === "video").map(r => r.key))], ["video:final"]);
    assert.ok(reads.some(r => r.kind === "poster" && r.key === "video:final"));
    assert.ok(reads.some(r => r.kind === "poster" && r.key === "video:clip-0" && r.at === "2120"));
    assert.equal(await row(43).locator("img").count(), 0);
    const initial = reads.filter(r => r.kind === "poster").length;
    assert.ok(initial < 45);
    await row(1).click();
    await page.waitForFunction(() => (document.querySelector("[data-studio-player] video")?.currentTime ?? 0) > 0.2);
    await row(43).scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('[data-studio-thumb-index="43"] img')?.naturalWidth > 0);
    assert.equal(await final.locator("video").count(), 1);
    console.log(theme, { shots: 44, initialPosterRequests: initial, uniqueVideoSources: 1, seek: "pass", lazyScroll: "pass" });
}
