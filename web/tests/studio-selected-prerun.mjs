import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { createServer } from "vite";

// Real Studio buttons with synthetic read and submit responses. No execution.
const server = await createServer({
    root: path.resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1", hmr: false },
    optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] },
});
const ep = { id: "ep4", canvasId: "canvas4", dramaId: "demo", episodeNumber: 4, title: "第4集", fullPlot: "丹房" };
const targets = [{ nodeId: "h3-a", segmentId: "canvas-clip-a" }, { nodeId: "h3-b", segmentId: "canvas-clip-b" }];
const source = {
    version: 2, fps_num: 24, fps_den: 1,
    segments: [{ id: "story-a", title: "独立段", shot_ids: ["s1"] }, { id: "story-b", title: "坏参考", shot_ids: ["s2"] }],
    shots: [{ id: "s1", duration_frames: 144, visual: "见山" }, { id: "s2", duration_frames: 144, visual: "入殿" }],
};
const nodes = targets.map((target, i) => ({
    id: target.nodeId, type: "minimax-h3:video",
    metadata: { segments: [{ id: target.segmentId, productionClipProjection: { targetId: source.segments[i].id },
        prompt: i ? "看 <Picture 4>" : "见山", duration: 6, referenceBindings: [] }] },
}));
const key = ({ nodeId, segmentId }) => JSON.stringify([nodeId, segmentId]);
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const preflights = [], submits = [], errors = [];
    let predecessorRequired = false;
    let unsupportedScope = false;
    let planSalt = "";
    let missingFirst = false;
    let alreadyCompleted = false;
    let aggregateOnly = false;
    let paused = false;
    let resumes = 0;
    page.on("pageerror", error => errors.push(error.message));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    const originalLine = "那扇门怎么还是打不开？".repeat(12);
    const dialogueWarning = { code: "DIALOGUE_WINDOW_TIGHT",
        message: `第7镜（本段第2镜） · 林舟（画外音/OS）：对白时窗只有 4.50 秒，估算需 5.92 秒（少 1.42 秒）。原台词：「${originalLine}」；请提前开口或调整正式时长`,
        dialogue: { utteranceId: "UTT:test:7:1", speakerName: "林舟", voiceover: true, text: originalLine, clipNumber: 2,
            shots: [{ shotId: "shot-7", shotNumber: 7, shotInClip: 2 }], availableSeconds: 4.5, estimatedSeconds: 5.92 }
    };
    await page.route("**/*", async route => {
            const request = route.request();
        const url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const json = { ok: true, assets: [], episodes: [], tasks: [], projects: [], logs: [], versions: [], clipVideos: [],
            folders: [{ id: "demo", name: "Studio Demo", isDrama: true }], lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/demo/episodes") json.episodes = [ep];
        if (url.pathname === "/drama/episodes/ep4/production") json.production = { episodeId: ep.id, revision: 1, draft: { director: { source } } };
        if (url.pathname === "/drama/episodes/ep4") Object.assign(json, { episode: ep, canvas: { id: ep.canvasId, nodes } });
        if (url.pathname === "/canvas/projects/canvas4") json.project = { id: ep.canvasId, nodes: missingFirst ? nodes.slice(1) : nodes, revision: 1 };
        if (url.pathname === "/drama/demo/pipeline/status") Object.assign(json, { pause: { paused }, pipeline: { status: paused ? "paused" : "running" }, jobs: [] });
        if (url.pathname === "/drama/demo/pipeline/resume") { resumes++; paused = false; }
        if (url.pathname === "/drama/episodes/ep4/prerun") {
            const payload = request.postDataJSON();
            preflights.push(payload);
            const selected = payload.targets && !unsupportedScope ? new Set(payload.targets.map(key)) : null;
            const items = targets.map((target, i) => ({ ...target, index: i, targetId: source.segments[i].id,
                title: source.segments[i].title, status: (i || predecessorRequired) ? "error" : "ok",
                ...(i ? { dialogueWarnings: [dialogueWarning, {
                    code: dialogueWarning.code, message: "第8镜（本段第3镜） · 苏：对白时窗只有 0.50 秒，估算需 1.10 秒。原台词：「别过去。」",
                    dialogue: { ...dialogueWarning.dialogue, utteranceId: "UTT:short:1", speakerName: "苏", text: "别过去。",
                        shots: [{ shotId: "shot-8", shotNumber: 8, shotInClip: 3 }], availableSeconds: .5, estimatedSeconds: 1.1 }
                }] } : {}),
                issues: i ? ["提示词里的 <Picture 4> 没有对应的参考连线"]
                    : predecessorRequired ? ["本段启用了尾帧续接，依赖上一段「门外」的已归档视频"] : [],
            })).filter(item => !selected || selected.has(key(item)));
            const failed = items.filter(item => item.status === "error").length;
            const planHash = failed ? undefined : createHash("sha256").update(JSON.stringify([payload, planSalt])).digest("hex");
            Object.assign(json, { episodeId: ep.id, ok: failed === 0, total: items.length, warnings: 0, failed, items, notes: [], next: "", planHash });
        }
        if (url.pathname === "/canvas/generation/batch") {
            const submitted = request.postDataJSON();
            assert.match(submitted.command.idempotencyKey, /^studio-h3-batch-/);
            assert.ok(submits.every(previous => previous.command.idempotencyKey !== submitted.command.idempotencyKey), "each new consent gets a new request ID");
            submits.push(submitted);
            const reused = alreadyCompleted && !submitted.command.forceRegenerate;
            const outcomes = submitted.targets.map(target => ({ ...target, status: reused ? "reused" : "scheduled" }));
            const [first] = submitted.targets;
            Object.assign(json, { tasks: [{ ...first, taskId: "synthetic-task", plans: reused ? 0 : submitted.targets.length,
                nodeIds: [...new Set(submitted.targets.map(target => target.nodeId))],
                segmentIds: submitted.targets.map(target => target.segmentId),
                ...(aggregateOnly ? {} : { outcomes }),
            }], failures: [] });
        }
        return route.fulfill({ json });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep4&workspace=shots");
    await page.locator("[data-studio-segment-board]").waitFor();
    const checkbox = i => page.getByRole("checkbox", { name: "选择第 " + i + " 段", exact: true });
    const toggle = i => checkbox(i).click();
    const firstCard = page.locator('[data-segment="story-a"]');
    const generateButton = page.locator("[data-studio-segment-batch-generate]");
    const generate = async (n) => {
        assert.match(await generateButton.innerText(), new RegExp(`提交生成 · ${n} 段待检查`));
        await generateButton.click();
    };
    await toggle(1);
    await generate(1);
    await page.getByText(/已提交 1 段视频生成/).first().waitFor();
    await firstCard.and(page.locator('[data-studio-segment-dispatch="scheduled"]')).waitFor();
    assert.equal(await firstCard.getByText("已入队", { exact: true }).count(), 0);
    assert.match(await firstCard.getAttribute("aria-label"), /本次已排入生成队列/);
    assert.equal(await firstCard.evaluate(card => getComputedStyle(card).borderLeftWidth), "2px");
    assert.equal(await checkbox(1).isChecked(), false, "an exact scheduled receipt clears only that Clip");
    assert.deepEqual(preflights[0].targets, [targets[0]], "preflight must carry the exact selected canvas Clip, never the whole episode");
    assert.deepEqual(submits.map(call => call.targets), [[targets[0]]]);

    await toggle(2);
    await generate(1);
    const report = page.locator("[data-studio-prerun-report]");
    await report.getByText(/<Picture 4>.*没有对应的参考连线/).first().waitFor();
    assert.deepEqual(preflights[1].targets, [targets[1]]);
    assert.match(await report.innerText(), /第 2 段/);
    const shortTip = report.locator("[data-studio-prerun-dialogue] summary").filter({ hasText: "别过去。" });
    await shortTip.waitFor();
    assert.match(await shortTip.innerText(), /第8镜.*苏.*别过去。/);
    const dialogueTip = report.locator("[data-studio-prerun-dialogue] details").filter({ hasText: "林舟" });
    await dialogueTip.waitFor();
    assert.equal(await dialogueTip.count(), 1);
    assert.match(await dialogueTip.locator("summary").innerText(), /第7镜.*林舟.*4\.50 秒.*5\.92 秒.*1\.42 秒/);
    assert.ok(!(await dialogueTip.locator("summary").innerText()).includes(originalLine));
    await dialogueTip.locator("summary").click();
    assert.ok((await dialogueTip.innerText()).includes(originalLine));
    assert.ok((await dialogueTip.innerText()).includes("UTT:test:7:1"));

    assert.equal(submits.length, 1, "a selected broken target must still block generation");

    assert.equal(await page.locator("[data-studio-prerun-submit-passed]").count(), 0, "all blocks means no confirmation entry");
    await toggle(1);
    await generate(2);
    const confirmPassed = page.getByRole("button", { name: "仅提交通过的 1 段", exact: true });
    await confirmPassed.waitFor();
    assert.match(await report.innerText(), /尚未提交/);
    assert.deepEqual(preflights.slice(2).map(call => call.targets), [targets, [targets[0]]]);
    assert.equal(submits.length, 1, "a mixed review must never submit the passing target by itself");
    await confirmPassed.click();
    await page.waitForFunction(() => !document.querySelector("[data-studio-segment-batch-abort]"));
    assert.deepEqual(submits.map(call => call.targets), [[targets[0]], [targets[0]]]);
    assert.deepEqual(preflights.at(-1).targets, [targets[0]], "confirmation rechecks only the approved set");
    assert.equal(await page.getByRole("checkbox", { name: "选择第 2 段", exact: true }).isChecked(), true, "retain the failed segment for repair");

    await toggle(1);
    await generate(2);
    await confirmPassed.waitFor();
    predecessorRequired = true;
    await confirmPassed.click();
    await report.getByText(/依赖上一段/).first().waitFor();
    assert.equal(submits.length, 2, "a new continuity failure invalidates the old approval");
    assert.equal(await confirmPassed.count(), 0);

    predecessorRequired = false;
    await generate(2);
    await confirmPassed.waitFor();
    planSalt = "same Clip IDs but a different prompt or reference";
    await confirmPassed.click();
    await page.getByText(/已通过体检的 Clip 输入有变化/).first().waitFor();
    assert.equal(submits.length, 2, "changed inputs with the same Clip IDs invalidate the partial approval");
    planSalt = "";
    await generate(2);
    await confirmPassed.waitFor();
    await toggle(2);
    assert.equal(await confirmPassed.count(), 0, "changing the selection invalidates the approval");
    unsupportedScope = true;
    await generate(1);
    await page.getByText(/未返回与所选段逐一匹配的体检结果/).first().waitFor();
    assert.equal(submits.length, 2, "an older Backend must not silently submit using an unverified scope");
    unsupportedScope = false;
    await toggle(2);
    await generate(2);
    await confirmPassed.waitFor();
    const resolution = page.locator("[data-studio-segment-batch-resolution]");
    await resolution.click();
    await page.getByRole("menuitem", { name: /1080p/ }).first().click();
    assert.equal(await confirmPassed.count(), 0, "changing the resolution invalidates consent");
    await resolution.click();
    await page.getByRole("menuitem", { name: "沿用各段已保存 / 模型默认" }).first().click();
    assert.equal(await confirmPassed.count(), 0, "returning to the old resolution must not revive consent");

    await generate(2);
    await confirmPassed.waitFor();
    missingFirst = true;
    await confirmPassed.click();
    await page.getByText(/第 1 段还没有同步到画布 H3 节点/).first().waitFor();
    assert.equal(submits.length, 2, "deletion after review invalidates the approval before generation");
    missingFirst = false;

    await toggle(2);
    alreadyCompleted = true;
    await generate(1);
    const forceDialog = page.getByRole("dialog").filter({ hasText: "本次没有排队生成" });
    await forceDialog.waitFor();
    assert.equal(submits.length, 3);
    assert.deepEqual(submits.at(-1).targets, [targets[0]]);
    assert.equal(submits.at(-1).command.skipCompleted, true);
    await forceDialog.getByRole("button", { name: "不用了", exact: true }).click();
    await forceDialog.waitFor({ state: "hidden" });

    const reusedReceipt = firstCard.locator('[data-studio-segment-dispatch="reused"]');
    await reusedReceipt.waitFor();
    assert.equal(await reusedReceipt.innerText(), "已复用成片");
    const reuseExplanation = page.getByRole("tooltip").filter({ hasText: "已有成片与本次生成输入一致" });
    await reusedReceipt.getByText("已复用成片", { exact: true }).hover();
    await reuseExplanation.waitFor({ state: "visible" });
    await page.mouse.move(0, 0);
    await reuseExplanation.waitFor({ state: "hidden" });
    assert.equal(submits.length, 3, "dismissing the dialog never submits a force request");
    assert.equal(await checkbox(1).isChecked(), true, "keep the reused Clip selected after dismissal");

    await generate(1);
    await forceDialog.waitFor();
    assert.equal(submits.length, 4, "reopening only checks for reuse again");
    assert.deepEqual(submits.at(-1).targets, [targets[0]]);
    assert.equal(submits.at(-1).command.skipCompleted, true);
    await forceDialog.getByRole("button", { name: "强制重拍", exact: true }).click();
    await page.getByText(/已提交 1 段强制重拍/).first().waitFor();
    assert.equal(submits.length, 5, "force submits once after explicit confirmation");
    assert.deepEqual(submits.at(-1).targets, [targets[0]]);
    assert.equal(submits.at(-1).command.forceRegenerate, true);

    paused = true;
    alreadyCompleted = false;
    await page.evaluate(() => localStorage.setItem("drama-studio:paused:demo", "1"));
    await page.reload();
    await page.locator("[data-studio-segment-board]").waitFor();
    await toggle(1);
    await toggle(2);
    await generate(2);
    const resumePassed = page.getByRole("button", { name: "仅提交通过的 1 段", exact: true });
    await resumePassed.waitFor();
    await report.getByText(/整剧保持暂停/).waitFor();
    assert.equal(resumes, 0, "mixed preflight is read-only even while production is paused");
    assert.equal(submits.length, 5);
    await resumePassed.click();
    await page.getByText(/已提交 1 段视频生成/).first().waitFor();
    assert.equal(resumes, 0, "manual batch must not resume the drama");
    assert.equal(paused, true);
    assert.equal(submits.length, 6);
    assert.deepEqual(submits.at(-1).targets, [targets[0]]);

    // An aggregate can confirm the number of plans but cannot confirm this Clip.
    aggregateOnly = true;
    await checkbox(2).uncheck();
    await checkbox(1).check();
    await generate(1);
    const unconfirmedReceipt = firstCard.locator('[data-studio-segment-dispatch="unconfirmed"]');
    await unconfirmedReceipt.waitFor();
    assert.equal(await unconfirmedReceipt.innerText(), "入队未确认，请查队列");
    assert.equal(await checkbox(1).isChecked(), true, "the Clip stays selected without a matched receipt");
    assert.equal(submits.length, 7, "an unknown result never replays the request");
    assert.deepEqual(submits.at(-1).targets, [targets[0]]);
    assert.deepEqual(errors, []);
    console.log("PASS: exact partial approval, continuity, old scope, resolution change, deleted target, force replay, and pause consequences");
} finally {
    await browser?.close();
    await server.close();
}
