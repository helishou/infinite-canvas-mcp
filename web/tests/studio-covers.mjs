import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// node tests/studio-refresh.mjs --covers [--dark]
export async function checkStudioCovers(page, origin, theme) {
    const media = execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=2",
        "-threads", "1", "-c:v", "libvpx", "-f", "webm", "pipe:1",
    ]);
    const replacementMedia = execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=240x320:r=8:d=2",
        "-threads", "1", "-c:v", "libvpx", "-f", "webm", "pipe:1",
    ]);
    const image = execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "color=c=darkcyan:s=320x180",
        "-threads", "1", "-frames:v", "1", "-c:v", "libwebp", "-f", "image2pipe", "pipe:1",
    ]);
    const ids = Array.from({ length: 30 }, (_, n) => n + 1);
    // A failed new attempt must not hide the previously selected, playable take.
    const olderTakeKey = "video:clip5";
    const missingTakeKey = "video:clip6";
    const source = {
        shots: ids.map(n => ({ id: "S" + n, duration_frames: 48, visual: "镜头 " + n })),
        segments: ids.map(n => ({ id: "A" + n, shot_ids: ["S" + n], title: "视频段 " + n })),
    };
    const clips = ids.map(n => ({
        id: "clip" + n, productionClipProjection: { targetId: "A" + n }, duration: 2,
        resultStorageKey: "video:clip" + n, inputOutdated: n === 7 || n === 9, archived: n === 8 || n === 10, status: n === 5 || n === 6 ? "error" : "success", prompt: "已准备好",
    }));
    const requests = [];
    let modelResponse = "complete", revision = 1, tailEnabled = false;
    const tailWrites = [];
    let replacementKey = "";
    const firstPoster = Promise.withResolvers();
    const firstMetadata = Promise.withResolvers();
    const replacementMetadata = Promise.withResolvers();
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.pathname === "/drama/episodes/ep0/production/segment-video-models") {
            if (modelResponse === "missing") return route.fulfill({ json: { ok: true } });
            if (modelResponse === "unsupported") return route.fulfill({ status: 404, json: { error: "not supported" } });
            return route.fulfill({ json: { ok: true, models: {}, explicit: {} } });
        }
        if (url.pathname === "/drama/episodes/ep0/production/ops" && route.request().method() === "POST") {
            const body = route.request().postDataJSON();
            assert.equal(body.expectedRevision, revision);
            tailWrites.push(body.ops);
            tailEnabled = body.ops[0].boundary.tailFrame;
            revision++;
            return route.fulfill({ json: { ok: true, production: { revision } } });
        }
        if (url.pathname === "/drama/episodes/ep0") return route.fulfill({ json: {
            ok: true, canvas: { nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { productionOwnerKind: "episode", productionOwnerId: "ep0",
                segments: clips.map((clip, i) => ({ ...clip, ...(i === 0 && replacementKey ? { resultStorageKey: replacementKey } : {}), tailFrameContinuation: i === 0 && tailEnabled })) } }] },
        } });
        if (url.pathname === "/drama/episodes/ep0/production") return route.fulfill({ json: { ok: true, production: {
            episodeId: "ep0", revision, draft: { director: { source: { ...source, segments: source.segments.map(segment =>
                ["A4", "A6"].includes(segment.id) ? { ...segment, state: { selectedVideo: { canvasRevision: 0, nodeId: "h3", segmentId: "clip" + segment.id.slice(1),
                    storageKey: "video:clip" + segment.id.slice(1), state: segment.id === "A4" ? "current" : "archive_missing", dimensions: { width: 1600, height: 896 } } } } : segment) }, boundaries: tailWrites.at(-1)?.map(op => op.boundary) ?? [] } },
        } } });
        if (url.pathname.startsWith("/media/")) {
            const key = decodeURIComponent(url.pathname.slice(7));
            const poster = url.searchParams.get("poster") === "1";
            requests.push({ key, poster });
            if (poster) {
                if (key === "video:clip1") await firstPoster.promise;
                return ["video:clip2", "video:clip3"].includes(key) ? route.fulfill({ status: 404 })
                    : route.fulfill({ contentType: "image/webp", body: image });
            }
            if (key === "video:clip3") return route.fulfill({ status: 404 });
            if (key === "video:clip1") await firstMetadata.promise;
            if (key === "video:clip1-new") await replacementMetadata.promise;
            return route.fulfill({ contentType: "video/webm", body: key === "video:clip1-new" ? replacementMedia : media });
        }
        return route.fallback();
    });
    await page.setViewportSize({ width: 1440, height: 860 });
    const entry = origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme;
    await page.goto(entry);
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const card = n => page.getByRole("button", { name: "打开第 " + n + " 段" });
    await card(1).waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="打开第 4 段"] img')?.naturalWidth > 0);
    assert.equal(await card(4).locator("[data-studio-segment-resolution]").textContent(), "1600 × 896");
    assert.equal(await card(4).locator("video").count(), 0);
    assert.ok(!requests.some(x => !x.poster && x.key === "video:clip4"), "known dimensions do not request the video");
    assert.ok(!requests.some(x => !x.poster && x.key === "video:clip1"), "slow poster gets the connection before the legacy probe");
    await card(5).scrollIntoViewIfNeeded();
    assert.equal(await card(5).getAttribute("data-studio-video"), "1", "a failed new generation keeps the currently selected take's cover");
    await page.waitForFunction(() => document.querySelector('[aria-label="打开第 5 段"] img')?.naturalWidth > 0);
    assert.ok(requests.some(x => x.poster && x.key === olderTakeKey));
    assert.equal(await card(5).locator('xpath=ancestor::*[@data-segment]').locator('[data-studio-segment-state]').getAttribute("data-studio-segment-state"), "failed");
    assert.equal(await card(6).getAttribute("data-studio-video"), "0", "known missing archives do not get a play cover");
    assert.ok(!requests.some(x => x.key === missingTakeKey));

    firstPoster.resolve();
    await page.waitForFunction(() => document.querySelector('[aria-label="打开第 1 段"] img')?.naturalWidth > 0);
    const fallback = card(2).locator("video[data-studio-cover-fallback]");
    await fallback.waitFor({ state: "visible" });
    assert.equal(await fallback.evaluate(el => el.paused && el.readyState >= 2), true);
    assert.equal(await card(2).locator("video").count(), 1, "share one video for dimensions and fallback");
    assert.equal(await card(2).getByText("暂无封面").count(), 0);
    await card(3).getByText("暂无封面").waitFor();
    assert.equal(await card(1).locator("img").getAttribute("loading"), "eager");
    assert.equal(await card(4).locator("img").getAttribute("loading"), "lazy");
    const badge = card(1).locator("[data-studio-segment-resolution]");
    const expectTransparent = async () => {
        assert.equal(await badge.textContent(), "");
        assert.equal(await badge.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    };
    const waitForSize = size => page.waitForFunction(
        text => document.querySelector('[aria-label="打开第 1 段"] [data-studio-segment-resolution]')?.textContent === text, size,
    );
    assert.equal(await badge.count(), 1);
    const probe = card(1).locator("[data-studio-segment-resolution-probe]");
    await probe.waitFor({ state: "attached" });
    assert.equal(await probe.getAttribute("preload"), "metadata");
    assert.equal(await card(30).locator("[data-studio-segment-resolution-probe]").count(), 0, "off-screen cards do not probe");
    assert.ok(!requests.some(x => !x.poster && x.key === "video:clip30"));
    await expectTransparent();
    firstMetadata.resolve();
    await waitForSize("320 × 180");
    const reviewCard = card(1).locator('xpath=ancestor::*[@data-segment]');
    const reviewPill = reviewCard.locator('[data-studio-segment-state="review"]');
    const reviewDetail = /视频仍可预览，暂不计入当前成片/;
    await reviewPill.waitFor();
    assert.equal(await reviewCard.getByText(reviewDetail).count(), 0, "status details must not occupy space inside the card");
    await reviewPill.hover();
    const reviewTooltip = page.getByRole("tooltip").filter({ hasText: reviewDetail });
    await reviewTooltip.waitFor({ state: "visible" });
    await page.mouse.move(0, 0);
    await reviewTooltip.waitFor({ state: "hidden" });
    await reviewPill.focus();
    await reviewTooltip.waitFor({ state: "visible" });
    await reviewPill.blur();
    await reviewTooltip.waitFor({ state: "hidden" });
    const beforeClick = requests.length;
    // Even when the optional poster fails, clicking the same card must play its real video.
    await card(2).click();
    await page.waitForFunction(() => document.querySelector("video[data-studio-seg-player]")?.readyState >= 2);
    // The player already presents duration; keep video versions directly below it.
    await page.locator("[data-studio-segment-versions]").waitFor();
    assert.equal(await page.locator("[data-studio-seg-facts]").count(), 0);
    assert.ok(requests.some(x => !x.poster && x.key === "video:clip2"));
    const tailToggle = page.getByRole("radio", { name: "尾帧参考" });
    for (const [name, tailFrame, videoContinuation, motionContext] of [["尾帧参考",true,false,false],["视频续写",false,true,false],["潜空间续写",false,false,true],["不承接",false,false,false]]) {
        const choice=page.getByRole("radio", {name,exact:true});
        const [saved] = await Promise.all([
            page.waitForResponse(res => new URL(res.url()).pathname.endsWith("/production/ops")),
            choice.click({ timeout: 8_000 }),
        ]);
        assert.equal(saved.status(), 200);
        await page.waitForFunction(name => {
            const box = document.querySelector(`[data-studio-seg-continuity] input[aria-label="${name}"]`);
            return box?.checked && !box.matches(":disabled");
        }, name);
        assert.deepEqual(tailWrites.at(-1).map(({ type, boundary: { from, to, tailFrame,videoContinuation,motionContext } }) => ({ type, from, to, tailFrame,videoContinuation,motionContext })),
            [{ type: "set_director_boundary", from: "A1", to: "A2", tailFrame,videoContinuation,motionContext }]);
    }
    // Simulate the backend publishing a replacement while keeping the mounted board/card.
    replacementKey = "video:clip1-new";
    await page.locator('[data-studio-editor-tab="references"]').click();
    const refreshedCanvas = page.waitForResponse(res => new URL(res.url()).pathname === "/drama/episodes/ep0");
    await page.getByRole("button", { name: "刷新参考图与音色真值" }).click();
    assert.equal((await refreshedCanvas).status(), 200);
    await page.locator("[data-studio-seg-prev]").click();
    assert.equal(await tailToggle.isDisabled(), true, "the first Clip has no predecessor");
    await page.getByRole("button", { name: "关闭", exact: true }).last().click();
    await page.waitForFunction(() => document.querySelector('[aria-label="打开第 1 段"] [data-studio-segment-resolution-probe]')?.getAttribute("src")?.includes("clip1-new"));
    await expectTransparent();
    replacementMetadata.resolve();
    await waitForSize("240 × 320");
    console.log(theme, { mediaRequestsBeforeClick: beforeClick, posterBytes: image.length, videoBytes: media.length,
        decodedSizes: ["320 × 180", "240 × 320"] });
    // The editor follows the rendered filter, not consecutive formal numbers.
    const prev = page.locator("[data-studio-seg-prev]"), next = page.locator("[data-studio-seg-next]");
    const editor = page.getByRole("dialog").filter({has:page.locator("[data-studio-seg-continuity]")});
    const expectSegment = async n => editor.getByText(new RegExp("第 " + n + " / 30 段")).waitFor();
    const closeEditor = async () => { await editor.getByRole("button", {name:"关闭", exact:true}).last().click(); await editor.waitFor({state:"hidden"}); };
    await page.getByRole("button", {name:/输入有变化 2/}).click();
    await card(7).click(); await expectSegment(7);
    assert.equal(await prev.isDisabled(),true);
    await next.click(); await expectSegment(9);
    assert.equal(await next.isDisabled(),true);
    // Keyboard navigation uses precisely the same filtered order.
    await page.locator('[data-studio-editor-tab="shots"]').focus();
    await page.keyboard.press("Alt+ArrowLeft"); await expectSegment(7);
    await closeEditor();
    await page.locator("[data-studio-segment-filter-archived]").click();
    await card(8).click(); await expectSegment(8);
    await editor.getByText("已归档 · 只读").waitFor();
    assert.equal(await editor.locator("[data-studio-shot-edit]").first().isDisabled(),true);
    assert.equal(await editor.locator("[data-studio-seg-regenerate]").isDisabled(),true);
    assert.equal(await editor.locator("[data-studio-seg-save]").isDisabled(),true);
    const archivedMode=editor.getByRole("radio",{name:"视频续写",exact:true});
    assert.equal(await archivedMode.isDisabled(),false);
    await Promise.all([page.waitForResponse(res=>new URL(res.url()).pathname.endsWith("/production/ops")),archivedMode.click()]);
    await page.waitForFunction(()=>document.querySelector('[data-studio-seg-continuity] input[value="video-continuation"]')?.checked);
    assert.equal(tailWrites.at(-1)[0].boundary.to,"A8");
    assert.equal(await editor.locator("[data-studio-seg-refine]").isDisabled(),true);
    await editor.locator('[data-studio-editor-tab="prompt"]').click();
    assert.equal(await editor.locator("[data-studio-seg-rewrite]").isDisabled(),true);
    await editor.locator('[data-studio-editor-tab="shots"]').click();
    assert.equal(await prev.isDisabled(),true);
    await next.click(); await expectSegment(10);
    assert.equal(await next.isDisabled(),true);
    await prev.click(); await expectSegment(8);
    await closeEditor();
    await page.getByRole("button", {name:/全部 28/}).click();
    await card(7).click(); await expectSegment(7);
    await next.click(); await expectSegment(9); // skips archived segment 8
    await closeEditor();
    for (const variant of ["missing", "unsupported"]) {
        modelResponse = variant;
        await page.goto(entry);
        await page.locator('[data-studio-panel="script"]').waitFor();
        const response = page.waitForResponse(res => new URL(res.url()).pathname.endsWith("/segment-video-models"));
        await page.getByRole("button", { name: "分镜", exact: true }).click();
        assert.equal((await response).status(), variant === "missing" ? 200 : 404);
        await card(1).waitFor();
        await page.waitForFunction(() => {
            const board = document.querySelector("[data-studio-segment-board]");
            return board?.getAttribute("aria-busy") === "false"
                && (board.querySelector("[data-studio-segment-poster]")?.naturalWidth ?? 0) > 0;
        });
    }
    console.log("Studio covers remain playable when this backend has no Clip model metadata");

}
