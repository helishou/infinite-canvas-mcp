import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const source = {
    shots: [{ id: "S1", duration_frames: 48, visual: "镜头一" }, { id: "S2", duration_frames: 48, visual: "镜头二" }, { id: "S3", duration_frames: 48, visual: "镜头三" }],
    segments: [{ id: "A1", shot_ids: ["S1"], title: "片段甲" }, { id: "A2", shot_ids: ["S2"], title: "片段乙" }, { id: "A3", shot_ids: ["S3"], title: "片段丙" }],
};
const currentKey = id => "video:" + id;
const activeHistory = process.argv.includes("--active-history");
const nodes = ["A1", "A2"].map(id => ({
    id: "node-" + id, type: "minimax-h3:video", metadata: { ...(id === "A2" && activeHistory ? { status: "loading", runtimeTaskId: "in-flight-parent" } : {}), segments: [{
        id: "same-local-id", status: id === "A2" && activeHistory ? "loading" : "success", ...(id === "A2" && activeHistory ? { parentTaskId: "in-flight-parent", runtimeTaskId: "in-flight-child" } : {}), duration: 2, prompt: "镜头准备好",
        productionClipProjection: { targetId: id }, resultStorageKey: currentKey(id),
        results: [{ storageKey: currentKey(id) }, ...(id === "A1" ? [{ storageKey: "video:kept-no-log" }] : [])],
    }] },
}));
const log = (id, time) => ({
    id: "log-" + id, nodeId: "node-" + id, segmentId: "same-local-id", projectId: "canvas0",
    status: "success", platform: "minimax-h3", model: "MODEL-" + id, startedAt: time, runtimeTaskId: "task-" + id,
    outputs: [{ mimeType: "video/mp4", storageKey: currentKey(id), durationMs: id === "A1" ? 1500 : 4500 }],
});

export async function checkStudioVersionOwnership(page, origin, theme) {
    const mediaFixture = color => execFileSync("ffmpeg", ["-v","error","-f","lavfi","-i",`color=c=${color}:s=160x90:r=4:d=2`,"-threads","1","-c:v","libvpx","-f","webm","pipe:1"]);
    const videoCurrent=mediaFixture("darkcyan"), videoOther=mediaFixture("darkorange");
    const reads = [], previews = [], restores = [], receiptReads = [], visualWrites = [], visualInspections=[], repairEdits=[], repairQueues=[], manualWrites=[], manualGenerations=[];
    const restoredPrompt = "Saved H3 prompt for the selected take.";
    const stored = "River <Picture 1> <Picture 2>, bell <Picture 3>.";
    const draft = "Draft " + stored;
    const compiledPrompt = "Draft River <Picture 1> <Picture 1>, bell <Picture 2>.";
    const copy = (id, target, metadata = {}) => ({
        id, type: "minimax-h3:video",
        metadata: { ...metadata, segments: [{ id: "same-local-id", status: "success", duration: 2,
            prompt: "wrong " + id, productionClipProjection: { targetId: target }, resultStorageKey: currentKey(id) }] },
    });
    const fixtureNodes = [
        copy("archive-A1", "A1", { productionOwnerId: "ep0", productionArchiveLabel: "已归档" }),
        copy("other-A1", "A1", { productionOwnerId: "other-ep" }),
        ...nodes, copy("duplicate-A3-1", "A3"), copy("duplicate-A3-2", "A3"),
    ];
    const secondClip = nodes[1].metadata.segments[0];
    secondClip.prompt = stored;
    secondClip.inputOutdated = true;
    secondClip.generationLogId = "log-A2";
    secondClip.results = [
        { storageKey: currentKey("A2"), generationLogId: "log-A2-later" },
        { storageKey: currentKey("A2"), generationLogId: "log-A2" },
    ];
    secondClip.referenceBindings = ["river", "same", "bell"].map((id, i) => ({
        id, assetId: id, storageKey: "image:" + id, label: id, order: i, mediaType: "image",
        role: id === "bell" ? "prop" : "scene", enabled: true, usage: "reference", tags: [],
    }));
    await page.addInitScript(() => {
        window.copied = [];
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => window.copied.push(text) } });
    });
    const logs = [
        { ...log("A2", "2026-01-04T10:00:00Z"), id: "log-A2-later", params: { submission: { authoredPrompt: "Later archived authored", compiledPrompt: "Compiled unchanged" } } },
        { ...log("A2", "2026-01-03T10:00:00Z"), params: { submission: { authoredPrompt: "Current archived authored", compiledPrompt: "Compiled unchanged" }, providerSubmission: {prompt: "Wire current"} } },
        { ...log("A2", "2026-01-01T10:00:00Z"), id: "log-detached", runtimeTaskId: undefined,
            outputs: [{ mimeType: "video/mp4", storageKey: "video:historical-distinct", durationMs: 5200 }] },
        { ...log("A2", "2026-01-05T10:00:00Z"), id: "log-failed", status: "failed" },
        log("A1", "2026-01-02T10:00:00Z"),
    ];
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.pathname === "/drama/projects/demo/episodes") return route.fulfill({ json: { ok: true, episodes: [{
            id: "ep0", canvasId: "canvas0", episodeNumber: 1, title: "第 1 集", fullPlot: "测试剧情",
        }] } });
        if (url.pathname.endsWith("/segment-video-models")) return route.fulfill({ json: { ok: true, models: {}, explicit: {} } });
        if (url.pathname === "/drama/episodes/ep0" || url.pathname === "/canvas/projects/canvas0") {
            reads.push(url.pathname);
            return route.fulfill({ json: { ok: true, canvas: { id: "canvas0", nodes: fixtureNodes, revision: 7 + restores.length + manualWrites.length }, project: { id: "canvas0", nodes: fixtureNodes, revision: 7 + restores.length + manualWrites.length } } });
        }
        if (url.pathname === "/drama/episodes/ep0/production") {
            reads.push(url.pathname);
            return route.fulfill({ json: { ok: true, production: { episodeId: "ep0", revision: 1 + restores.length, draft: { director: { source } } } } });
        }
        if (url.pathname === "/canvas/projects/canvas0/ops" && route.request().method() === "POST") {
            const body = route.request().postDataJSON();
            const op = (body.operations || body.ops)[0];
            assert.equal(op.type, "update_h3_segment");
            assert.equal(op.nodeId, "node-A2");
            assert.equal(op.segmentId, "same-local-id");
            assert.equal(op.patch.promptCustom, true);
            manualWrites.push(op.patch.prompt);
            secondClip.prompt = op.patch.prompt;
            return route.fulfill({json:{ok:true,project:{id:"canvas0",nodes:fixtureNodes,revision:7+restores.length+manualWrites.length},operationResults:[{ok:true,updatedSegmentIds:["same-local-id"]}]}});
        }
        if (url.pathname.endsWith("/pipeline/segments/generate")) {
            manualGenerations.push(route.request().postDataJSON());
            return route.fulfill({json:{ok:true,created:1}});
        }
        if (url.pathname === "/drama/episodes/ep0/production/segment-submission-preview") {
            previews.push(route.request().postDataJSON());
            if (previews.length === 2) return route.fulfill({ status: 400, json: { ok: false, error: "画布已变化" } });
            return route.fulfill({ json: { ok: true, mediaSubmitted: false, compiledPrompt, authoredPrompt:route.request().postDataJSON().prompt,
                submissionPreview:{basis:"planned",model:"MODEL-A2",workflow:null,engine:null,routeTarget:"local",duration:2,width:864,height:480,taskMode:"ref2va",
                    requiresMaterialization:false,referenceInputs:[{ordinal:1,label:"river",storageKey:"image:river",mediaType:"image",role:"scene",materialized:true,sha256:"a".repeat(64)},{ordinal:2,label:"bell",storageKey:"image:bell",mediaType:"image",role:"prop",materialized:true,sha256:"b".repeat(64)}]},
                images: [
                { ordinal: 1, label: "river", storageKey: "image:river" }, { ordinal: 2, label: "bell", storageKey: "image:bell" },
            ] } });
        }
        if (url.pathname === "/drama/episodes/ep0/production/director-visual-inspection") {
            visualInspections.push(route.request().postDataJSON());
            return route.fulfill({json:{ok:true,mediaSubmitted:false}});
        }
        if (url.pathname === "/drama/episodes/ep0/production/director-visual-review") {
            visualWrites.push(route.request().postDataJSON());
            return route.fulfill({json:{ok:true,mediaSubmitted:false}});
        }
        if(url.pathname==="/drama/episodes/ep0/production/director-visual-repair-edit"){
            if(route.request().method()==="GET"){
                assert.equal(url.searchParams.get("targetId"),"A2");
                assert.equal(url.searchParams.get("basis"),"a".repeat(64));
                return route.fulfill({json:{ok:true,targetId:"A2",basis:"a".repeat(64),prompt:"Original visual prompt",mediaSubmitted:false}});
            }
            repairEdits.push(route.request().postDataJSON());
            return route.fulfill({json:{ok:true,receipt:{operationId:repairEdits.at(-1).operationId,reviewBasis:"a".repeat(64)},replayed:false,mediaSubmitted:false}});
        }
        if(url.pathname.endsWith("/pipeline/segments/visual-repair")){
            repairQueues.push(route.request().postDataJSON());
            return route.fulfill({json:{ok:true,requested:1,created:1,reused:0}});
        }
        if (url.pathname === "/drama/episodes/ep0/production/director-prompt-audit") {
            const last=visualWrites.at(-1);
            return route.fulfill({json:{ok:true,episodeId:"ep0",semanticVerified:false,mediaSubmitted:false,clips:[{
                targetId:"A2",clipNumber:2,shotIds:["S2"],duration:2,references:[{}],issues:[],technicalStatus:"no_static_findings",
                reviewBasis:(repairEdits.length?"d":"a").repeat(64),visualReview:repairEdits.length?"not_reviewed":last?.decision||"not_reviewed",visualReceipt:last&&!repairEdits.length?{note:last.note,decision:last.decision}:null,repairEdit:repairEdits.length?{operationId:repairEdits.at(-1).operationId,reviewBasis:"a".repeat(64),note:last.note}:null,modelObservation:{model:"fixture::vision",observation:{verdict:"possible_mismatch",observations:[{sampleIndex:0,referenceIndex:1,note:"Fixture mismatch"}],limitations:["Only sampled frames"]}},
                reviewReferences:[{id:"r",ordinal:1,label:"Room",role:"scene",storageKey:"image:river",sha256:"b".repeat(64),verified:"b".repeat(64)}],
                selectedVideo:{storageKey:"video:A2",sha256:"c".repeat(64),sampleTimesMs:[0,1000],submitted:{model:"MODEL-A2"},submissionEvidence:{basis:"recorded_submission",authoredPromptComparison:"different",orderedImageComparison:"different",images:[{id:"old",ordinal:1,label:"Historical portrait",role:"character_identity",purpose:["identity"],storageKey:"image:old",sha256:"f".repeat(64),verified:"f".repeat(64)},{id:"tail",ordinal:2,label:"Historical tail",role:"motion_reference",usage:"continuity_reference",storageKey:"image:tail",sha256:"e".repeat(64),verified:null}]}}
            }]}});
        }
        if (url.pathname === "/drama/episodes/ep0/production/segment-submission-receipt") {
            assert.equal(url.searchParams.get("targetId"),"A2");
            receiptReads.push(url.pathname);
            return route.fulfill({json:{ok:true,basis:"recorded_submission",targetId:"A2",generationLogId:"log-A2",taskId:"task-A2",model:"ORIGINAL MODEL",compiledPrompt:"Stored original compiled",referenceInputs:[]}});
        }
        if (url.pathname === "/drama/episodes/ep0/production/ops" && route.request().method() === "POST") {
            restores.push(route.request().postDataJSON());
            secondClip.generationLogId = "log-A2-later";
            secondClip.prompt = restoredPrompt;
            source.shots[1].visual = "版本专属分镜";
            return route.fulfill({ json: { ok: true, production: { episodeId: "ep0", revision: 2, draft: { director: { source } } } } });
        }
        if (url.pathname === "/generation-logs") {
            reads.push(url.pathname + url.search);
            const filter = url.searchParams.get("nodeId");
            return route.fulfill({ json: { ok: true, logs: filter ? logs.filter(row => row.nodeId === filter) : logs } });
        }
        if (url.pathname.startsWith("/media/")) {
            const key=decodeURIComponent(url.pathname.slice("/media/".length));
            if(key==="video:A2" || key==="video:historical-distinct") return route.fulfill({contentType:"video/webm",body:key==="video:A2"?videoCurrent:videoOther});
            return route.fulfill({ status: 404 });
        }
        return route.fallback();
    });
    await page.goto(origin + "/tests/studio-version-ownership.html?dramaId=demo&episodeId=ep0&theme=" + theme, { waitUntil: "commit" });
    if (process.argv.includes("--active-history")) {
        page.setDefaultTimeout(120_000);
        await page.getByRole("button", { name: "分镜", exact: true }).click();
        await page.getByRole("button", { name: "打开第 2 段", exact: true }).click();
        await page.locator("[data-studio-history-toggle]").click();
        const row = page.locator('[data-studio-version="log-A2-later"]');
        await row.getByRole("button", { name: "设为当前", exact: true }).click();
        await page.locator(".ant-popconfirm").getByRole("button", { name: "设为当前", exact: true }).click();
        await row.getByText("当前", { exact: true }).waitFor();
        assert.equal(restores.length, 1);
        assert.equal(restores[0].ops[0].generationLogId, "log-A2-later");
        await page.waitForFunction(text => [...document.querySelectorAll("[data-studio-seg-prompt-input]")].some(el =>
            el.textContent === text || el.value === text), restoredPrompt);
        console.log("Studio: selected archived version during generation; one formal POST, current badge and original prompt read back.");
        return;
    }
    await page.locator('[data-studio-panel="script"]').waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-director-audit]").click();
    const audit=page.locator("[data-studio-director-audit-report]");
    await audit.getByText("查看实际归档视频抽样 · 2 帧").click();
    await audit.getByText("对照当前真实参考图，并记录观察").click();
    const review=audit.locator("[data-studio-visual-review]");
    await review.getByText("抽样 1 · 图 1：Fixture mismatch").waitFor();
    await review.getByText("当前选片的原始参考图记录").click();
    await review.getByText("原始正文与当前：不同 · 记录图序与当前：不同").waitFor();
    await review.getByAltText("Historical portrait").waitFor();
    await review.getByText("原图未核实").waitFor();
    assert.equal(await review.getByAltText("Historical tail").count(),0,"unverified historical bytes must not be rendered");
    assert.equal(await review.getByAltText("Room").count(),1,"current and historical references remain separate");
    assert.equal(visualInspections.length,0,"opening review must never spend model tokens");
    await review.getByPlaceholder("描述实际观察依据与问题").fill("服装颜色与定妆图不一致");
    await review.getByRole("button",{name:"需局部返修",exact:true}).click();
    await review.getByText("人工抽样审核：需局部返修",{exact:true}).waitFor();
    assert.equal(visualWrites.length,1);assert.equal(visualWrites[0].targetId,"A2");assert.equal(visualWrites[0].basis,"a".repeat(64));
    assert.equal(restores.length,0,"review cannot write production or trigger another selection");
    await review.getByRole("button",{name:"返修本段",exact:true}).click();
    await page.getByText("仅按当前保存输入重新生成这一段？",{exact:true}).waitFor();
    await page.locator(".ant-popconfirm").getByRole("button",{name:/取消|Cancel/}).click();
    await review.getByRole("button",{name:"修改返修提示词",exact:true}).click();
    const repairEditor=page.getByRole("dialog",{name:"修订本段视觉提示词"});
    await repairEditor.getByRole("textbox",{name:"返修提示词"}).fill("Corrected costume visual prompt");
    await repairEditor.getByRole("button",{name:"仅保存返修提示词"}).click();
    await review.getByText("已保存定向返修",{exact:false}).waitFor();
    assert.equal(repairEdits.length,1);assert.equal(repairEdits[0].targetId,"A2");
    assert.equal(repairEdits[0].prompt,"Corrected costume visual prompt");
    assert.equal(repairQueues.length,0,"Saving repair must never generate");
    await review.getByRole("button",{name:"生成已修订段",exact:true}).click();
    await page.getByText("按已保存的返修提示词生成本段？",{exact:true}).waitFor();
    await page.locator(".ant-popconfirm").getByRole("button",{name:/取消|Cancel/}).click();
    assert.equal(repairQueues.length,0,"Cancel leaves repair saved only");
    await review.getByRole("button",{name:"生成已修订段",exact:true}).click();
    await page.locator(".ant-popconfirm").getByRole("button",{name:"确认返修本段"}).click();
    await audit.waitFor({state:"hidden"});
    assert.deepEqual(repairQueues,[{episodeId:"ep0",targetId:"A2",basis:"a".repeat(64),editOperationId:repairEdits[0].operationId}]);
    // The explicit save and queue admission each refresh the episode and production.

    const open = async (n, id) => {
        await page.getByRole("button", { name: "打开第 " + n + " 段" }).click();
        await page.locator("[data-studio-history-toggle]").click();
        const version = page.locator('[data-studio-version="log-' + id + '"]');
        await version.getByText("当前", { exact: true }).waitFor();
        return version;
    };
    const first = await open(1, "A1");
    assert.equal(await page.locator('[data-studio-version="log-A2"]').count(), 0, "第一段不能预览另一节点的同 ID Clip 产物");
    assert.ok((await first.innerText()).includes("1.5 秒"));
    await page.locator('[data-studio-version="canvas:video:kept-no-log"]').getByText("画布留存", { exact: true }).waitFor();
    await page.getByRole("button", { name: "关闭", exact: true }).last().click();
    const second = await open(2, "A2");
    assert.equal(await page.locator('[data-studio-version="log-A1"]').count(), 0);
    assert.ok((await second.innerText()).includes("4.5 秒"));
    const detached = page.locator('[data-studio-version="log-detached"]');
    await detached.getByText("仅可预览：此版本没有关联生成任务").waitFor();
    assert.equal(await detached.locator("[data-studio-version-set-current]").count(), 0);
    assert.ok(await detached.locator("[data-studio-version-preview]").isVisible());
    assert.equal(await page.locator('[data-studio-version="log-failed"]').count(), 0);
    const later = page.locator('[data-studio-version="log-A2-later"]');
    await later.getByRole("button", { name: "设为当前" }).waitFor();
    assert.equal(await later.getByText("当前", { exact: true }).count(), 0);
    const readsBeforeComparison = reads.slice();
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    const editor = page.locator("[data-studio-seg-prompt-input]");
    await editor.fill(draft);
    await later.locator("[data-studio-version-preview]").click();
    const toggle = page.locator("[data-studio-take-compare-toggle]");
    await toggle.click();
    const comparison = page.locator("[data-studio-take-comparison]");
    await comparison.getByText("两份回执指向同一归档视频", {exact:true}).waitFor();
    await comparison.getByText("当时编辑正文：不同", {exact:true}).waitFor();
    await comparison.getByText("当时编译正文：相同", {exact:true}).waitFor();
    await comparison.getByText("记录的引擎正文：未记录，无法核对", {exact:true}).waitFor();
    await comparison.getByText("当前选片仍来自旧输入，现行制作稿已修改。", {exact:true}).waitFor();
    assert.equal(await comparison.locator("video").count(),1,"same file should only load one player");
    for (const details of await comparison.locator("summary").all()) await details.click();
    await comparison.getByText("Current archived authored", {exact:true}).waitFor();
    await comparison.getByText("Later archived authored", {exact:true}).waitFor();
    await toggle.click();
    assert.equal(await comparison.count(),0);
    await page.getByRole("button",{name:"返回版本列表",exact:true}).click();
    await page.locator("[data-studio-inline-history-preview]").waitFor({state:"hidden"});
    assert.equal(restores.length,0,"comparison cannot select or save");
    assert.equal(receiptReads.length,0,"reuse existing history receipts without additional reads");
    await second.getByText("当前",{exact:true}).waitFor();
    await detached.locator("[data-studio-version-preview]").click();
    await page.locator("[data-studio-take-compare-toggle]").click();
    await comparison.getByText("两份回执指向不同归档视频", {exact:true}).waitFor();
    assert.equal(await comparison.locator("video").count(),2,"different archive keys get separate players");
    await comparison.locator("video").evaluateAll(async videos => {
        for(const video of videos) {
            if(video.readyState===0) await new Promise((resolve,reject)=>{video.addEventListener("loadedmetadata",resolve,{once:true});video.addEventListener("error",reject,{once:true});});
            if(!Number.isFinite(video.duration) && video.duration!==Infinity) throw Error("fixture media did not decode");
        }
    });
    assert.match(await comparison.locator("video").nth(0).getAttribute("src"),/A2/);
    assert.match(await comparison.locator("video").nth(1).getAttribute("src"),/historical-distinct/);
    await comparison.getByText("5.2 秒",{exact:true}).waitFor();
    await page.getByRole("button",{name:"返回版本列表",exact:true}).click();
    await page.locator("[data-studio-inline-history-preview]").waitFor({state:"hidden"});
    assert.equal(restores.length,0);
    assert.deepEqual(reads,readsBeforeComparison,"comparison reuses the open history and does not refetch episode or history");
    assert.ok(await editor.evaluate(el => (el.value || el.textContent)?.includes("Draft")), "compare preserves unsaved prompt");
    const copySubmission = page.locator("[data-studio-seg-copy-submission]");
    await copySubmission.click();
    await page.waitForFunction(() => window.copied.length === 1);
    assert.deepEqual(previews, [{ canvasId: "canvas0", targetId: "A2", nodeId: "node-A2", segmentId: "same-local-id", expectedCanvasRevision: 7, prompt: draft }]);
    const full = "【本段参考图 · 按提交顺序】\nPicture 1: river · image:river\nPicture 2: bell · image:bell\n\n" + compiledPrompt;
    assert.deepEqual(await page.evaluate(() => window.copied), [full]);
    await page.locator("[data-studio-seg-copy-prompt]").click();
    await page.waitForFunction(() => window.copied.length === 2);
    await copySubmission.click();
    await page.getByText("复制提交全文失败：画布已变化").waitFor();
    assert.deepEqual(await page.evaluate(() => window.copied), [full, draft], "a rejected preview cannot fall back to raw or stale data");
    assert.equal(previews.length, 2);
    assert.equal(reads.filter(path => path === "/drama/episodes/ep0").length, 3, "one initial read plus save and queue refreshes");
    assert.equal(reads.filter(path => path === "/drama/episodes/ep0/production").length, 3, "one initial read plus save and queue refreshes");
    await page.locator("[data-studio-seg-submission-detail]").click();
    const submission=page.locator("[data-studio-submission-detail]");
    await submission.getByText("下次提交 · 预览",{exact:true}).waitFor();
    await submission.getByText("Stored original compiled",{exact:true}).waitFor();
    assert.equal(await submission.getByText("预计提交正文",{exact:true}).count(),1);
    assert.equal(await submission.getByText("864 × 480",{exact:false}).count(),1);
    assert.equal(await submission.locator("[data-studio-submission-references]").first().locator("img").count(),2);
    await submission.locator("xpath=ancestor::*[@role='dialog']").locator(".ant-modal-close").click();
    assert.equal(restores.length,0,"submission preview does not save dirty editor");
    await editor.fill(stored);
    assert.equal(previews.length,3,"one preview request for the detail");
    assert.equal(receiptReads.length,1,"one exact selected-take receipt request");
    assert.equal(reads.filter(path => path === "/canvas/projects/canvas0").length, 0);
    assert.deepEqual(reads.filter(path => path.includes("mediaDuration=true")).map(path => new URL(path, origin).searchParams.get("nodeId")), ["node-A1", "node-A2"]);
    await later.getByRole("button", { name: "设为当前", exact: true }).click();
    await page.locator(".ant-popconfirm").getByRole("button", { name: "设为当前", exact: true }).click();
    await later.getByText("当前", { exact: true }).waitFor();
    assert.equal(restores.length, 1, "one selection sends one formal operation");
    assert.equal(restores[0].expectedRevision, 1);
    assert.deepEqual(restores[0].ops, [{ type: "select_director_result", targetKind: "segment", targetId: "A2",
        nodeId: "node-A2", generationLogId: "log-A2-later", storageKey: currentKey("A2"), canvasRevision: 7 }]);
    await page.waitForFunction(text => document.querySelector("[data-studio-seg-prompt-input]")?.textContent === text
        || document.querySelector("[data-studio-seg-prompt-input]")?.value === text, restoredPrompt);
    const savedBody = await editor.innerText();
    const recoveryDraft = savedBody + "\n保留临时草稿";
    await editor.fill(recoveryDraft);
    await page.locator('[data-studio-editor-tab="shots"]').click();
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    assert.equal(await editor.innerText(), recoveryDraft);
    await page.locator("[data-studio-seg-prev]").click();
    await page.locator("[data-studio-seg-next]").click();
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    await editor.waitFor();
    assert.equal(await editor.innerText(), recoveryDraft, "draft survives switching stable segments");
    assert.equal(restores.length,1,"browsing does not save or select");
    const complete = [
        "subject_definitions:\n<Subject 1> is river in <Picture 1>",
        "summary:\n[Ref2VA] River.",
        "retention_analysis:\n<Picture 1> (shots): fully_preserved",
        "detailed_description:\n[Shot 1] 0.0-2.0s River flows.",
        "overall_soundscape:\nWater",
        "non_diegetic_music:\nN/A",
    ].join("\n");
    await editor.fill(complete);
    await page.locator("[data-studio-seg-save]").click();
    await page.waitForFunction(()=>document.querySelector("[data-studio-editor-footer] [role=status]")?.textContent==="已保存");
    assert.deepEqual(manualWrites,[complete],"save button submits just the exact authored prompt once");
    assert.equal(manualGenerations.length,0,"save does not submit media");
    const modal = page.locator("[data-studio-editor-layout]");
    const divider = modal.locator("[data-studio-editor-divider]");
    await divider.focus();
    await divider.press("Home");
    assert.equal(await divider.getAttribute("aria-valuenow"),"35");
    await divider.press("End");
    assert.equal(await divider.getAttribute("aria-valuenow"),"85");
    await page.setViewportSize({width:1440,height:900});
    await divider.focus();
    await divider.press("ArrowLeft");
    assert.equal(await divider.getAttribute("aria-valuenow"),"80");
    assert.equal(await editor.innerText(), complete);
    await page.setViewportSize({width:390,height:844});
    assert.equal(await divider.isVisible(),false);
    const narrow = await modal.evaluate(el => ({width: el.clientWidth, scroll: el.scrollWidth, exceeding: [...el.querySelectorAll("*")].filter(child => child.getBoundingClientRect().right > el.getBoundingClientRect().right + 2 && child.getBoundingClientRect().width > 0 && !child.closest("[data-studio-ref-bar]")).slice(0,12).map(child=>({tag:child.tagName,cls:String(child.className),right:child.getBoundingClientRect().right}))}));
    assert.ok(narrow.scroll <= narrow.width + 1, "narrow editor overflow: " + JSON.stringify(narrow));
    await page.setViewportSize({width:1440,height:900});
    await page.locator("[data-studio-seg-next]").click();
    await page.locator("[data-studio-seg-refine]").click();
    await page.locator(".ant-message-notice-title").getByText("本段关联了多个画布 Clip，无法安全定位。请先确认画布绑定", { exact: true }).waitFor();
    assert.ok(await page.locator("[data-studio-seg-refine]").isVisible(), "refine must not leave the ambiguous Clip editor");
    console.log("Studio history, inline comparison, restored draft, explicit single save with no generation, keyboard resize and narrow layout passed.");
}
