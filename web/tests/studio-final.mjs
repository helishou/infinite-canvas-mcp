import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// node tests/studio-refresh.mjs --final [--dark]. Studio + StrictMode, synthetic HTTP only.
export async function checkStudioFinal(page, origin, theme) {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-final-shots-"));
    let media, opening;
    try {
        const file = path.join(dir, "clip.webm");
        // Use a seekable file rather than a pipe, so WebM writes its 5s duration into the header.
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=5", "-f", "lavfi", "-i", "sine=frequency=480:sample_rate=48000:duration=4.98",
            "-vf", "drawbox=c=red:w=iw:h=ih:t=fill:enable='eq(n,39)'", "-c:v", "libvpx", "-c:a", "libopus", "-b:a", "24k", "-threads", "1", file]);
        media = readFileSync(file);
        opening = execFileSync("ffmpeg", ["-v","error","-i",file,"-frames:v","1","-threads","1","-c:v","png","-f","image2pipe","pipe:1"]);
    } finally {
        rmSync(dir, { recursive: true });
    }
    const production = "/drama/episodes/ep0/production";
    const workflow = {};
    let revision = 1, sourceHash = "draft-A", receiptHash;
    const auditRequests = [], cutpointReads = [], cutpointSaves = [];
    let cutpointProofAvailable=false;
    const concat = [], deletes = [];
    let confirmFinal;
    const finalConfirmed = new Promise(resolve => { confirmFinal = resolve; });
    const source = {
        fps_num: 24, fps_den: 1,
        shots: [
            { id: "S1", story_order: 6, duration_frames: 24, action: "推门" },
            { id: "S2", story_order: 7, duration_frames: 24, action: "进屋", scene_id: "outside" },
            { id: "S3", story_order: 8, duration_frames: 48, action: "等候", scene_id: "inside", transition: "cut" },
            { id: "S4", story_order: 10, duration_frames: 24, action: "转身" },
            { id: "S5", story_order: 11, duration_frames: 72, action: "回头" },
        ],
        segments: [{ id: "A", shot_ids: ["S1", "S2"] }, { id: "B", shot_ids: ["S3"] }, { id: "C", shot_ids: ["S4", "S5"] }],
    };
    const clip = (targetId, duration, key) => ({
        id: "clip-" + targetId, productionClipProjection: { targetId }, duration,
        resultStorageKey: "video:" + key, status: "success",
    });
    const canvasRevision = 17;
    // Production may lag the canvas. Never infer a receipt just because a video is playable.
    const select = (targetId, key, overrides = {}) => {
        source.segments.find(s => s.id === targetId).state = { selectedVideo: {
            canvasRevision, nodeId: "h3", segmentId: "clip-" + targetId, storageKey: "video:" + key,
            state: "current", ...overrides,
        } };
    };
    select("C", "third", { canvasRevision: canvasRevision - 1 });
    const segments = [clip("C", 4, "third"), clip("OLD", 7, "legacy"), clip("A", 2, "first")];
    // Synthetic endpoint reproduces the current exact-evidence contract, using
    // actual decoded fixture bytes and current selected segment identities.
    const sha256 = createHash("sha256").update(media).digest("hex");
    const currentCutpointSide = target => {
        const clip = segments.find(item => item.productionClipProjection.targetId === target.id);
        if (!clip?.resultStorageKey || target.state?.selectedVideo?.state !== "current" ||
            target.state.selectedVideo.storageKey !== clip.resultStorageKey) return null;
        return {targetId:target.id,nodeId:"h3",segmentId:clip.id,storageKey:clip.resultStorageKey,
            generationLogId:clip.generationLogId||"",sha256,durationMs:5000};
    };
    const edges = () => source.segments.slice(1).map((target,i)=>{
        const previous=source.segments[i],left=currentCutpointSide(previous),right=currentCutpointSide(target);
        const basis=cutpointProofAvailable&&left&&right ? createHash("sha256")
            .update(JSON.stringify([sourceHash,left,right,previous.shot_ids,target.shot_ids])).digest("hex"):null;
        const saved=workflow.finalCutpointReviews?.find(item=>item.left.targetId===previous.id&&item.right.targetId===target.id);
        return {leftTargetId:previous.id,rightTargetId:target.id,leftClipNumber:i+1,rightClipNumber:i+2,basis,
            left:basis?{storageKey:left.storageKey,sha256:left.sha256,sampleTimesMs:[4500,4900]}:null,
            right:basis?{storageKey:right.storageKey,sha256:right.sha256,sampleTimesMs:[0,500]}:null,
            status:!basis?"insufficient":saved?.evidenceBasis===basis?"reviewed_"+saved.decision:"not_checked",
            legacyReview:saved&&saved.evidenceBasis!==basis?saved.decision:null};
    });
    await page.route("**/*", async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === "/drama/episodes/ep0") return route.fulfill({ json: {
            ok: true, canvas: { id: "canvas0", revision: canvasRevision, nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments } }] },
        } });
        if (path === "/canvas/projects/canvas0") return route.fulfill({ json: {
            ok: true, project: { id: "canvas0", revision: canvasRevision, nodes: [] },
        } });
        if (path === "/generation-logs") return route.fulfill({ json: { ok: true, logs: [{
            id: "log-first-v2", status: "success", projectId: "canvas0", nodeId: "h3", segmentId: "clip-A",
            outputs: [{ storageKey: "video:first-v2" }], startedAt: "2025-02-03T10:02:00Z", finishedAt: "2025-02-03T10:03:00Z",
        }] } });
        if (path === production) return route.fulfill({ json: { ok: true, production: {
            episodeId: "ep0", revision, draft: { director: { source, sourceHash, workflow, boundaries: [{ from: "A", to: "B", tailFrame: true, motionContext: false }] } },
        } } });
        if (path === production + "/director-prompt-audit") {
            assert.equal(request.method(),"GET");
            return route.fulfill({json:{ok:true,episodeId:"ep0",productionRevision:revision,canvasRevision,
                sourceHash,mediaSubmitted:false,semanticVerified:false,clips:[],continuity:edges()}});
        }
        if (path === "/drama/episodes/ep0/dialogue-audit") {
            const key = request.method() === "POST" ? request.postDataJSON().entries.find(e => e.targetId === "A").storageKey : "video:first";
            assert.equal(key, "video:first");
            auditRequests.push(request.method());
            return route.fulfill({ json: {
                ok: true, state: "ready", sourceHash: receiptHash ?? sourceHash, revision, total: 3, completed: 1, eligible: 1, segments: [{ targetId: "A", storageKey: key, verifiedSha256:sha256, reviewBasis:sha256, plan: [], message: "已按当前制作稿核对",
                repairEvidence: {taskId: "audit-fixture", evidenceToken: "revision-" + revision},
                report: { status: "review", note: "", lines: [{ id: "u1", text: source.utterances[0].text, status: "matched",
                    expectedStart: 0, expectedEnd: 3.5, heardStart: 0, heardEnd: 3.5, heardText: "", message: "",
                    reviewCues: [{ kind: "intra_line_gap", start: 0.8, end: 3.0 }] }] } }],
            } });
        }
        if (path === production + "/ops" && request.method() === "POST") {
            const { ops: [op], expectedRevision } = request.postDataJSON();
            if (op.type === "delete_director_clip") {
                deletes.push({ op, expectedRevision });
                source.segments = source.segments.filter(s => s.id !== "B");
                source.shots = source.shots.filter(s => s.id !== "S3");
                segments.splice(segments.findIndex(s => s.id === "clip-B"), 1);
                revision++;
                return route.fulfill({ json: { ok: true } });
            }
            if (op.type === "set_final_cutpoint_review") {
                cutpointSaves.push(op);
                const { left, right, decision,expectedEvidenceBasis } = op;
                const edge=edges().find(item=>item.leftTargetId===left.targetId&&item.rightTargetId===right.targetId);
                if (!edge?.basis || edge.basis!==expectedEvidenceBasis)
                    return route.fulfill({status:409,json:{ok:false,error:"切点媒体或导演意图已变化"}});
                workflow.finalCutpointReviews = [{ left, right, decision,evidenceBasis:edge.basis }];
                revision++;
                return route.fulfill({ json: { ok: true } });
            }
            assert.equal(op.type, "set_director_workflow");
            assert.ok(!("finalResource" in op.patch), "final video must use the checked compose endpoint");
            Object.assign(workflow, op.patch);
            return route.fulfill({ json: { ok: true } });
        }
        if (path === production + "/final-compose" && request.method() === "POST") {
            const { storageKey } = request.postDataJSON();
            await finalConfirmed;
            workflow.finalResource = { storageKey, at: new Date().toISOString() };
            return route.fulfill({ json: { ok: true, storageKey } });
        }
        if (path === "/agent/video-concat/tasks" && request.method() === "POST") {
            concat.push(request.postDataJSON());
            return route.fulfill({ json: { ok: true, task: { id: "concat" } } });
        }
        if (path === "/agent/runtime/tasks/concat") return route.fulfill({ json: {
            ok: true, task: { id: "concat", status: "succeeded", result: { media: { url: "/media/video:final", storageKey: "video:final" } } },
        } });
        if (path === "/canvas/projects/canvas0/h3-diagnose") {
            assert.equal(request.method(), "GET");
            cutpointReads.push(request.url());
            return route.fulfill({ json: { rows: [{ nodeId:"h3", segmentId:"clip-B", targetId:"B",
                video:{actual:{storageKey:"video:second"},submitted:{generationLogId:"log-B",references:[
                    {usage:"continuity_reference",storageKey:"image:submitted-B"}]}},
                tailContinuity:{state:"different_frame",source:{nodeId:"h3",segmentId:"clip-A"},expected:{video:"video:first"},outputVideo:"video:second"}
            }], truncated:false } });
        }
        if (path.startsWith("/media/")) {
            if (new URL(request.url()).searchParams.has("poster") || decodeURIComponent(path) === "/media/image:submitted-B")
                return route.fulfill({ contentType:"image/png",body:opening });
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
    // A slow download belongs to the options that were checked, even if the user edits the open form.
    let finishExport;
    const waitingExport = new Promise(resolve => { finishExport = resolve; });
    const requestedExports = [];
    await page.route("**/jianying/preflight*", route => {
        const { draftRoot } = route.request().postDataJSON();
        return route.fulfill({ json: { ok: true, preview: { draftRoot, revision: "checked-options", totalSegments: 1,
            availableSegments: 1, missingSegments: 0, staleSegments: 0, durationMs: 2000, mediaBytes: 8, captionCount: 0,
            warnings: [], segments: [{ index: 0, title: "推门", included: true, stale: false, durationMs: 2000 }] } } });
    });
    await page.route("**/jianying/delivery-preview*", route => {
        const {draftRoot,captions,revision:checkedRevision}=route.request().postDataJSON();
        if(checkedRevision!==undefined)assert.equal(checkedRevision,"checked-options");
        return route.fulfill({json:{ok:true,revision:"a".repeat(64),preflightRevision:"checked-options",
            manifest:{episodeId:"ep0"},preview:{draftRoot,captionCount:captions===false?0:1}}});
    });
    await page.route("**/jianying/deliveries*", route=>route.fulfill({json:{ok:true,deliveries:[]}}));
    await page.route("**/jianying/export*", async route => {
        requestedExports.push(route.request().postDataJSON());
        await waitingExport;
        return route.fulfill({ contentType: "application/zip", body: Buffer.from([80, 75, 5, 6, ...Array(18).fill(0)]) });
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
    const readiness = panel.locator("[data-studio-final-readiness]");
    // A confirmed H3 canvas edit refreshes both reads while Studio remains mounted.
    const notifyClipChange = () => page.evaluate(() => window.dispatchEvent(new CustomEvent(
        "drama-production:refresh-storyboard-track", { detail: { canvasId: "canvas0" } },
    )));
    const video = panel.locator("[data-studio-player] video[data-studio-video]");
    const previous = panel.locator("[data-studio-prev-shot]");
    const next = panel.locator("[data-studio-next-shot]");
    const expectShot = (no, key, seconds) => page.waitForFunction(({ no, key, seconds }) => {
        const video = document.querySelector("[data-studio-player] video[data-studio-video]");
        const active = document.querySelector('[data-studio-preview-row][data-active="true"]');
        return !!video && video.readyState >= 2 && !video.seeking && decodeURIComponent(new URL(video.currentSrc).pathname).endsWith(key)
            && active?.firstElementChild?.textContent === String(no) && Math.abs(video.currentTime - seconds) < 0.1;
    }, { no, key, seconds }, { timeout: 10_000 }).catch(async error => {
        const state = await video.evaluate(el => ({ src: el.currentSrc, time: el.currentTime, duration: el.duration, ready: el.readyState, seeking: el.seeking }));
        throw new Error(`Expected shot ${no} on ${key} at ${seconds}s; got ${JSON.stringify(state)} (HUD ${await panel.locator("[data-studio-preview-shot]").textContent()})`, { cause: error });
    });
    await rows.first().waitFor();
    await panel.getByRole("button", { name: "导出剪映草稿", exact: true }).click();
    const draftDialog = page.getByRole("dialog");
    const pathInput = draftDialog.getByRole("textbox", { name: "本机剪映草稿目录" });
    await pathInput.fill("C:/Drafts-A");
    await draftDialog.getByRole("button", { name: "检查导出内容" }).click();
    const downloadStarted = page.waitForRequest(r => new URL(r.url()).pathname.endsWith("/jianying/export"));
    const downloaded = page.waitForEvent("download");
    await draftDialog.getByRole("button", { name: "下载剪映草稿 ZIP" }).click();
    await downloadStarted;
    try { await pathInput.fill("C:/Drafts-B"); } finally { finishExport(); }
    assert.match((await downloaded).suggestedFilename(), /剪映草稿.*\.zip$/);
    assert.deepEqual(requestedExports.map(r => r.draftRoot), ["C:/Drafts-A"]);
    await page.getByText("剪映草稿 ZIP 已交给浏览器下载", { exact: true }).waitFor();
    assert.equal(await draftDialog.getByRole("button", { name: "检查导出内容" }).count(), 1, "edited options still need their own check");
    await draftDialog.getByRole("button", { name: "检查导出内容", exact: true }).waitFor();
    assert.equal(await draftDialog.getByText(/已提交下载请求/).count(), 0, "the old download must not mark the new options as submitted");
    await draftDialog.getByRole("button", { name: "检查导出内容", exact: true }).click();
    await draftDialog.getByRole("button", { name: "下载剪映草稿 ZIP" }).waitFor();
    await page.keyboard.press("Escape");
    await draftDialog.waitFor({ state: "hidden" });
    assert.deepEqual(await rows.allTextContents(), ["推门", "进屋", "等候", "转身", "回头"]);
    await expectShot(1, "video:first", 0);
    const label = panel.locator("[data-studio-preview-label]");
    const timeline = panel.locator("[data-studio-segment-timeline]");
    const timelineSegment = n => timeline.locator(`[data-studio-timeline-segment="${n}"]`);
    assert.equal(await timelineSegment(2).isDisabled(),true,"missing video is a disabled slot, not a shifted segment");
    assert.equal(await timelineSegment(1).getAttribute("aria-current"),"true");
    await panel.locator("[data-studio-final-duration]").filter({hasText:/实际片段 5.00 秒/}).waitFor();
    await timelineSegment(3).click();
    await expectShot(4,"video:third",0);
    assert.equal(await timelineSegment(3).getAttribute("aria-current"),"true");
    await timelineSegment(1).click();
    await expectShot(1,"video:first",0);
    assert.equal(await label.textContent(), "片段预览 · 第 1 段");
    assert.match(await panel.locator("[data-studio-continuous-preview]").innerText(), /连续播放 2\/3 段/);
    const blockers = panel.locator("[data-studio-final-blockers]");
    await blockers.locator("summary").click();
    assert.deepEqual(await blockers.locator("[data-studio-final-blocker] > span").allTextContents(), [
        "第 1 段有视频，缺少与当前输入匹配的回执", "第 2 段没有选用的视频", "第 3 段有视频，缺少与当前输入匹配的回执",
    ]);
    await blockers.locator("summary").click();
    await panel.getByRole("button", { name: "预览第 3 段" }).click();
    await expectShot(4, "video:third", 0);
    assert.equal(await label.textContent(), "片段预览 · 第 3 段");
    await row(1).locator("[data-studio-preview-action]").click();
    await expectShot(1, "video:first", 0);
    // Seek near actual end and let the real media play through the gap to segment 3.
    const continuousVideo=panel.locator("[data-studio-player] video[data-studio-video]");
    await continuousVideo.evaluate(el=>{el.muted=false;el.volume=.37;el.playbackRate=1.25;el.currentTime=el.duration-0.15;});
    // Deliberate user keyboard gesture on an actual review control; audible tone
    // fixture exercises policy behavior as well as native video decode.
    await panel.locator('[data-studio-shot-note="1"]').press("Space");
    const continuePreview=panel.locator('[data-studio-resume-preview]');
    await page.waitForFunction(()=>{const v=document.querySelector('[data-studio-player] video[data-studio-video]');return v&&decodeURIComponent(v.currentSrc).includes('video:third')&&(!v.paused||document.querySelector('[data-studio-resume-preview]'));});
    if(await continuePreview.isVisible())await continuePreview.click();
    await page.waitForFunction(()=>{const v=document.querySelector('[data-studio-player] video[data-studio-video]');return v&&decodeURIComponent(v.currentSrc).includes('video:third')&&!v.paused&&!v.muted&&v.volume===.37&&v.playbackRate===1.25;});
    await continuousVideo.evaluate(el=>el.pause());
    // Deterministic policy rejection on the destination element must expose
    // Continue rather than silently leave a paused frame (never force mute).
    await row(1).locator("[data-studio-preview-action]").click();await expectShot(1,"video:first",0);
    await continuousVideo.evaluate(el=>{el.muted=false;el.currentTime=el.duration-.15;});
    await page.evaluate(()=>{const play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){if(decodeURIComponent(this.currentSrc).includes('video:third')){HTMLMediaElement.prototype.play=play;return Promise.reject(new DOMException('Fixture autoplay blocked','NotAllowedError'));}return play.call(this);};});
    await panel.locator('[data-studio-shot-note="1"]').press("Space");
    await continuePreview.waitFor();assert.equal(await continuousVideo.evaluate(el=>el.muted),false);
    await continuePreview.click();
    await page.waitForFunction(()=>{const v=document.querySelector('[data-studio-player] video[data-studio-video]');return v&&decodeURIComponent(v.currentSrc).includes('video:third')&&!v.paused&&v.currentTime>0;});
    await continuousVideo.evaluate(el=>el.pause());
    await row(1).locator("[data-studio-preview-action]").click();
    await expectShot(1,"video:first",0);
    assert.deepEqual(concat,[],"continuous playback does not create an MP4");
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + theme + "-partial.png" });
    assert.equal(await readiness.innerText(), "已核对 0/3 段 · 未核实 2 段 · 缺片 1 段");
    assert.equal(await compose.isDisabled(), true, "one genuinely missing Clip still blocks composition");
    select("A", "first");
    select("C", "third");
    await notifyClipChange();
    await panel.getByText("已核对 2/3 段 · 缺片 1 段", { exact: true }).waitFor();
    assert.equal(await compose.isDisabled(), true, "an obsolete Clip must not fill the missing slot");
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
    await notifyClipChange();
    await panel.getByText("已核对 2/3 段 · 未核实 1 段", { exact: true }).waitFor();
    await row(3).locator("[data-studio-preview-action]").click();
    await expectShot(3, "video:second", 0);
    assert.equal(await compose.isEnabled(), true, "a selected but unverified video is advisory, not a missing Clip");
    assert.match(await panel.locator("[data-studio-final-status]").innerText(), /每段都有成片，可连续审片；1 段与当前输入不完全一致/);
    assert.match(await compose.getAttribute("title"), /1 段与当前输入不完全一致/);
    assert.deepEqual(concat, [], "showing an advisory never starts composition automatically");
    // Missing archive is still a blocker, even when its video key and ownership match.
    select("B", "second", { state: "archive_missing" });
    await notifyClipChange();
    await panel.getByText("已核对 2/3 段 · 缺片 1 段", { exact: true }).waitFor();
    assert.equal(await compose.isDisabled(), true, "missing archive cannot count as an available video");
    assert.equal(await timelineSegment(2).isDisabled(),true);
    assert.deepEqual(concat, []);
    select("B", "second");
    await page.reload();
    await panel.getByText("已核对 3/3 段", { exact: true }).waitFor();
    assert.equal(await compose.isEnabled(), true);
    await row(3).locator("[data-studio-preview-action]").click();
    await expectShot(3, "video:second", 0);
    const mainVideo = panel.locator("[data-studio-player] video[data-studio-video]");
    await mainVideo.evaluate(video => video.play());
    await panel.locator("[data-studio-cut-review]").click();
    const review = page.getByRole("dialog");
    assert.equal(await review.getByRole("combobox").inputValue(), "1", "global review follows the active Clip");
    assert.equal(await mainVideo.evaluate(video => video.paused), true, "opening review pauses the main player");
    await page.keyboard.press("Escape");
    const firstProof=page.waitForResponse(r=>new URL(r.url()).pathname===production+"/director-prompt-audit");
    await panel.locator('[data-studio-cutpoint-boundary="0"]').click();
    await firstProof;
    assert.equal(await review.getByRole("combobox").inputValue(), "0", "timeline opens its exact boundary");
    assert.deepEqual(await review.locator("[data-cut-version]").allTextContents(), ["采用版本 · first", "采用版本 · second"]);
    assert.equal(cutpointReads.length, 0, "opening playback review does not fetch diagnostic frames");
    assert.equal(await review.getByRole("button",{name:"可用",exact:true}).isDisabled(),true,"missing exact media proof must disable review");
    assert.deepEqual(cutpointSaves,[]);
    await page.keyboard.press("Escape");
    cutpointProofAvailable=true;
    await page.reload();
    await panel.getByText("已核对 3/3 段",{exact:true}).waitFor();
    await panel.locator('[data-studio-cutpoint-boundary="0"]').click();
    await review.getByRole("button", {name:"可用", exact:true}).click();
    await review.getByRole("button", {name:"可用", exact:true, pressed:true}).waitFor();
    assert.deepEqual(cutpointSaves.at(-1), {
        type:"set_final_cutpoint_review", decision:"usable", expectedEvidenceBasis:edges()[0].basis,
        left:{targetId:"A",nodeId:"h3",segmentId:"clip-A",storageKey:"video:first",generationLogId:""},
        right:{targetId:"B",nodeId:"h3",segmentId:"clip-B",storageKey:"video:second",generationLogId:""},
    });
    await page.keyboard.press("Escape");
    await page.reload();
    await panel.getByText("已核对 3/3 段", { exact: true }).waitFor();
    await panel.locator('[data-studio-cutpoint-boundary="0"]').click();
    await review.getByRole("button", {name:"可用", exact:true, pressed:true}).waitFor();
    await review.getByText("三帧对照与生成回执", { exact:true }).click();
    await review.getByText("当前设置：尾帧软参考", { exact:true }).waitFor();
    await review.getByText("剪辑：硬切", { exact:true }).waitFor();
    await review.getByText("跨场景", { exact:true }).waitFor();
    await review.getByText(/提交图与上一段当前归档的尾帧参考不同/).waitFor();
    assert.match(decodeURIComponent(await review.getByAltText("下一段 · 实际提交的尾帧参考").getAttribute("src")), /image:submitted-B/);
    await page.waitForFunction(() => {
        const el = document.querySelector("[data-cut-pair] figure video");
        if (!el || el.seeking || el.readyState < 2 || !el.duration || el.currentTime < el.duration - 0.001) return false;
        const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d"); ctx.drawImage(el, 0, 0, 1, 1);
        const [r,g,b] = ctx.getImageData(0, 0, 1, 1).data;
        return r > 200 && g < 40 && b < 40; // Only the actual last decoded frame is red.
    });
    await review.getByRole("button", {name:/连播切点前后/}).click();
    await review.locator('[data-cut-preview-phase="done"]').waitFor();
    const times = await review.locator("[data-cut-preview-phase] video").evaluateAll(els => els.map(e => e.currentTime));
    assert.ok(times[0] > 4.99 && Math.abs(times[1] - 0.5) < 0.15);
    await review.getByRole("button",{name:"重播"}).click();
    await review.getByRole("button", {name:"下一个切点"}).click();
    assert.equal(await review.getByRole("combobox").inputValue(), "1");
    assert.equal(await review.getByRole("button", {name:"可用", exact:true}).getAttribute("aria-pressed"), "false");
    await review.getByText("三帧对照与生成回执", { exact:true }).click();
    assert.equal(await review.locator("[data-cut-preview-phase]").count(),0);
    await review.getByText(/无法核实所选视频/).waitFor();
    await page.keyboard.press("Escape");
    assert.deepEqual(concat, [], "cut-point review never starts a media task");
    const posted = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === production + "/final-compose");
    await compose.click();
    try {
        const receipt = (await posted).postDataJSON();
        assert.ok(receipt.operationId);
        assert.equal(receipt.canvasId, "canvas0");
        assert.deepEqual(receipt.previousFinal, { storageKey: "", at: "", episodeStorageKey: "" });
        assert.equal(receipt.storageKey, "video:final");
        assert.equal(receipt.taskId, "concat");
        assert.deepEqual(receipt.clips, [
            { targetId: "A", nodeId: "h3", segmentId: "clip-A", storageKey: "video:first", duration: 2, generationLogId: "" },
            { targetId: "B", nodeId: "h3", segmentId: "clip-B", storageKey: "video:second", duration: 2, generationLogId: "" },
            { targetId: "C", nodeId: "h3", segmentId: "clip-C", storageKey: "video:third", duration: 4, generationLogId: "" },
        ]);
        assert.equal(await panel.locator('video[data-studio-video="final"]').count(), 0, "concat is not a saved final until confirmed");
        assert.equal(await panel.locator("[data-studio-download-final]").isDisabled(), true);
    } finally { confirmFinal(); }
    assert.deepEqual(concat.map(c => [c.videos, c.durations]), [[["video:first", "video:second", "video:third"], [2, 2, 4]]]);
    // Manual export does not interrupt current-Clip review; explicitly open the saved MP4.
    await panel.locator("[data-studio-preview-source-toggle]").waitFor();
    assert.equal(await panel.locator('video[data-studio-video="clip"]').count(),1);
    await panel.locator("[data-studio-preview-source-toggle]").click();
    await page.waitForFunction(() => document.querySelector('video[data-studio-video="final"]')?.readyState >= 2);
    assert.equal(await label.textContent(), "第 1 集 · 整集成片");
    assert.equal(await blockers.count(), 0);
    assert.deepEqual(await rows.allTextContents(), ["推门", "进屋", "等候", "转身", "回头"]);
    assert.equal(await note.inputValue(), "保留回头动作");
    assert.equal(await missingNote.inputValue(), "预留这个动作");
    // The same shot seeks the completed video, not the source Clip: (2 + 2 + 1) / 8 * 5s.
    await row(5).press("Enter");
    await expectShot(5, "video:final", 3.125);
    await panel.locator("[data-studio-final-duration]").filter({hasText:/实际成片 5.00 秒/}).waitFor();
    await timelineSegment(2).click();
    await expectShot(3, "video:final", 1.25);
    assert.equal(await timelineSegment(2).getAttribute("aria-current"),"true");
    assert.equal(await timeline.locator("[data-studio-timeline-locate]").innerText(),"编辑第 2 段");
    await timelineSegment(3).click();
    await expectShot(4, "video:final", 2.5);
    await video.evaluate(el => { el.currentTime = 0.001; });
    await expectShot(1, "video:final", 0);
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + theme + "-complete.png" });
    // An open review belongs to a specific formal script as well as the chosen video.
    // Simulate the existing authoritative production refresh. Neither refreshing nor playing media may call ASR.
    const audit = panel.locator("[data-studio-dialogue-audit]");
    const dialog = page.getByRole("dialog");
    const oldLine = "旧稿：等我一下", newLine = "新稿：现在出发";
    source.utterances = [{ id: "u1", text: oldLine, start: { shotId: "S1", localFrame: 0 }, end: { shotId: "S1", localFrame: 23 } }];
    await notifyClipChange();
    await row(1).getByText(oldLine, { exact: false }).waitFor();
    assert.deepEqual(auditRequests, []);
    await audit.click();
    await dialog.getByText(oldLine, { exact: true }).waitFor();
    const localRepair = dialog.getByRole("button", { name: "返修本段…" });
    await localRepair.waitFor();
    await dialog.getByText(/0\.80.*3\.00.*句内识别词间隔较长/).waitFor();
    const auditVideo = dialog.locator("video");
    // The closed cut-point modal keeps its video mounted; only poll the visible dialogue player.
    const visibleAuditVideo = '[role="dialog"]:not([aria-hidden="true"]) video';
    await page.waitForFunction(selector => Array.from(document.querySelectorAll(selector))
        .some(video => video.getClientRects().length > 0 && video.readyState >= 1), visibleAuditVideo, { timeout: 10_000 });
    await auditVideo.evaluate(v => {
        // Check the exact requested seek independently of decoded playback
        // advancement on a low-frame-rate fixture (8fps). Keep native seek.
        const descriptor=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,"currentTime");
        Object.defineProperty(v,"currentTime",{
            configurable:true,get(){return descriptor.get.call(this);},
            set(value){this.dataset.auditSeekRequested=String(value);descriptor.set.call(this,value);}
        });
        v.addEventListener("seeked", () => {
            v.pause(); v.dataset.auditSeek = String(v.currentTime);
        }, { once: true });
    });
    await dialog.getByRole("button", { name: "复听此处" }).click();
    await dialog.locator("video[data-audit-seek]").waitFor({ timeout: 10_000 });
    const actualSeek = await auditVideo.evaluate(v => Number(v.dataset.auditSeek));
    const requestedSeek=await auditVideo.evaluate(v=>Number(v.dataset.auditSeekRequested));
    assert.ok(Math.abs(requestedSeek-0.55)<0.001,"exact 0.25 second pre-roll on the measured gap");
    assert.ok(actualSeek>=0.42&&actualSeek<0.8,`decoded replay starts within the expected pre-roll, not at the beginning of the line (observed ${actualSeek})`);
    // A workflow-only revision must preserve a valid report, with zero audit reads or writes.
    const previousStatus = await panel.locator("[data-studio-final-status]").textContent();
    revision++;
    workflow.finalResource.at = "2025-02-03T10:01:00.000Z";
    await notifyClipChange();
    await page.waitForFunction(previous => document.querySelector("[data-studio-final-status]")?.textContent !== previous, previousStatus, { timeout: 10_000 });
    await dialog.getByText(oldLine, { exact: true }).waitFor();
    await localRepair.waitFor({state:"hidden"});
    await dialog.getByRole("button", { name: "核对当前版本" }).waitFor();
    assert.deepEqual(auditRequests, ["POST"]);
    // Editing the actual source instantly hides the old text, but rechecking is explicit.
    sourceHash = "draft-B"; revision++;
    source.utterances[0].text = newLine;
    await notifyClipChange();
    await row(1).getByText(newLine, { exact: false }).waitFor();
    const recheck = dialog.getByRole("button", { name: "核对当前版本" });
    await recheck.waitFor();
    assert.equal(await dialog.getByText(oldLine, { exact: true }).count(), 0);
    assert.deepEqual(auditRequests, ["POST"]);
    await recheck.click();
    await dialog.getByText(newLine, { exact: true }).waitFor();
    assert.equal(auditRequests.length, 2);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    // A stale server response must not pass merely because its selected media key still matches.
    receiptHash = "draft-A";
    await audit.click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await dialog.getByText(newLine, { exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    receiptHash = undefined;
    await audit.click();
    await dialog.getByText(newLine, { exact: true }).waitFor();
    // Losing the currently adopted Clip is also a change, and restoring it must not revive the old snapshot.
    const currentA = segments.find(s => s.productionClipProjection.targetId === "A");
    delete currentA.resultStorageKey;
    await notifyClipChange();
    await recheck.waitFor();
    await recheck.waitFor();
    assert.equal(await recheck.isEnabled(), true);
    assert.equal(await dialog.getByText(newLine, { exact: true }).count(), 0);
    currentA.resultStorageKey = "video:first";
    await notifyClipChange();
    await page.waitForFunction(() => !document.querySelector("[data-studio-dialogue-audit]")?.disabled);
    assert.equal(await recheck.isEnabled(), true);
    assert.equal(await dialog.getByText(newLine, { exact: true }).count(), 0);
    assert.equal(auditRequests.length, 4);
    await page.keyboard.press("Escape");
    // Replacing an adopted take leaves the previous assembled file downloadable. Review must
    // now play the replacement itself, so a note cannot describe F1 while being saved against A2.
    const oldFinal = workflow.finalResource.storageKey;
    currentA.resultStorageKey = "video:first-v2";
    select("A", "first-v2");
    // The adopted A2 log is newer than F1; no explicit stale flag is needed.
    assert.notEqual(workflow.finalResource.stale, true);
    revision++;
    const concatsBefore = concat.length, auditsBefore = auditRequests.length;
    await notifyClipChange();
    await panel.locator("[data-studio-final-stale]").waitFor();
    await row(1).locator("[data-studio-preview-action]").click();
    await expectShot(1, "video:first-v2", 0);
    await panel.locator('[data-studio-cutpoint-boundary="0"]').click();
    await review.getByRole("button",{name:"可用",exact:true,pressed:false}).waitFor();
    assert.notEqual(edges()[0].basis,workflow.finalCutpointReviews[0].evidenceBasis);
    assert.equal(await review.getByRole("button",{name:"可用",exact:true}).getAttribute("aria-pressed"),"false","replacement take cannot retain previous cutpoint approval");
    await page.keyboard.press("Escape");
    const historical = panel.locator("[data-studio-download-final]");
    assert.equal(await historical.isEnabled(), true);
    assert.equal(workflow.finalResource.storageKey, oldFinal);
    const replacementNote = panel.locator('[data-studio-shot-note="1"]');
    await replacementNote.fill("复核替换后的推门动作");
    const saved = page.waitForResponse(r => r.request().method() === "POST"
        && new URL(r.url()).pathname === production + "/ops"
        && r.request().postDataJSON().ops[0].patch.finalReviewNotes?.some(n => n.text === "复核替换后的推门动作"));
    await replacementNote.press("Enter");
    await saved;
    assert.equal(workflow.finalReviewNotes.find(n => n.text === "复核替换后的推门动作")?.videoKey, "video:first-v2");
    // A new assembly can be reviewed again; a later explicit invalidation switches it back to Clips.
    workflow.finalResource = { storageKey: "video:final-v2", at: "2025-02-03T10:04:00Z" };
    revision++;
    await notifyClipChange();
    // Stage11 preserves an explicitly opened segment review even when a fresh
    // full assembly exists. Returning to the full result is explicit, too.
    await expectShot(1,"video:first-v2",0);
    await panel.locator("[data-studio-preview-source-toggle]").click();
    await expectShot(1,"video:final-v2",0);
    workflow.finalResource.stale = true;
    revision++;
    await notifyClipChange();
    await panel.locator("[data-studio-final-stale]").waitFor();
    // Historical full playback is intentionally not synchronized to the
    // current shot timeline. Check source and visible stale HUD, not active shot.
    assert.match(decodeURIComponent(await mainVideo.evaluate(el=>el.currentSrc)),/video:final-v2/);
    assert.match(await panel.locator("[data-studio-preview-shot]").textContent(),/旧版画面/);
    await row(1).locator("[data-studio-preview-action]").click();
    await expectShot(1,"video:first-v2",0);
    assert.equal(concat.length, concatsBefore);
    assert.equal(auditRequests.length, auditsBefore);
    await page.locator('[data-studio-workspace="story"]').click();
    const shot = id => page.locator(`[data-studio-script-shot="${id}"]`);
    await shot("S3").click();
    const deleteShot = page.locator("[data-studio-shot-delete]");
    assert.equal((await deleteShot.textContent()).trim(), "删除镜头及所在段");
    await deleteShot.click();
    const deletion = page.locator(".ant-modal-confirm").filter({ hasText: "删除这个镜头及所在剧情段？" });
    await deletion.getByRole("button", { name: /取\s*消/ }).click({ timeout: 10_000 }).catch(async error => {
        throw new Error("Deletion dialogs: " + JSON.stringify(await page.locator(".ant-modal").allTextContents()), { cause: error });
    });
    await deletion.waitFor({ state: "hidden" });
    assert.deepEqual(deletes, []);
    await deleteShot.click();
    const expectedRevision = revision;
    await deletion.getByRole("button", { name: "删除剧情段" }).click();
    await shot("S3").waitFor({ state: "detached" });
    assert.deepEqual(deletes, [{ expectedRevision,
        op: { type: "delete_director_clip", segmentId: "B", expectedCanvasRevision: canvasRevision, confirmed: true } }]);
    assert.equal(await shot("S2").count(), 1);
    assert.equal(await shot("S4").count(), 1);
    console.log(theme, "passed: full shot list, missing video, cross-Clip seek/navigation/download, stable review notes, ordered composition and final seek");
}
