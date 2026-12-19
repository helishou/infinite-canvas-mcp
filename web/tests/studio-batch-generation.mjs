import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export async function checkStudioBatchGeneration(page, origin, theme) {
    page.setDefaultTimeout(12_000);
    const ids = ["unfinished", "finished"];
    const targets = ids.map(id => ({ nodeId: "test-h3", segmentId: "clip-" + id }));
    const source = {
        shots: ids.map(id => ({ id: "shot-" + id, duration_frames: 48, visual: "镜头 " + id })),
        segments: ids.map((id, i) => ({ id, shot_ids: ["shot-" + id], title: "片段 " + (i + 1) })),
    };
    const canvas = { nodes: [{
        id: "test-h3", type: "minimax-h3:video", metadata: {
            segments: targets.map(({ segmentId }, i) => ({
                id: segmentId, duration: 2, prompt: "摄影机逐渐推近",
                productionClipProjection: { targetId: ids[i] },
                ...(i === 1 ? { status: "completed", resultStorageKey: "video:finished" } : {}),
            })),
        },
    }] };
    const submissions = [], checks = [];
    await page.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const data = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [{ id: "demo", name: "Studio Demo", isDrama: true }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/demo/episodes") data.episodes = [{ id: "ep0", canvasId: "canvas0", episodeNumber: 1, title: "Episode 1", fullPlot: "A scene" }];
        if (url.pathname === "/drama/episodes/ep0") data.canvas = canvas;
        if (url.pathname === "/canvas/projects/canvas0") data.project = canvas;
        if (url.pathname === "/drama/episodes/ep0/production") data.production = { episodeId: "ep0", revision: 1, draft: { director: { source } } };
        if (url.pathname === "/drama/episodes/ep0/prerun") {
            const input = request.postDataJSON();
            const planHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
            checks.push({ ...input, planHash });
            Object.assign(data, { episodeId: "ep0", total: input.targets.length, failed: 0, warnings: 0, notes: [], next: "", summary: "", planHash,
                items: input.targets.map((target, index) => ({ ...target, index, status: "ok" })) });
        }
        if (url.pathname === "/canvas/generation/batch") {
            const requestBody = request.postDataJSON();
            submissions.push(requestBody);
            data.tasks = [{ ...targets[0], segmentIds: targets.map(item => item.segmentId), taskId: "task-" + submissions.length,
                plans: requestBody.command.skipCompleted && !requestBody.command.params?.resolution ? 1 : 2,
                outcomes: targets.map((target, i) => ({ ...target, status: i === 1 && requestBody.command.skipCompleted && !requestBody.command.params?.resolution ? "reused" : "scheduled" })),
            }];
            data.failures = [];
        }
        return route.fulfill({ json: data });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const select = async () => {
        await page.getByRole("checkbox", { name: "选择第 1 段" }).check();
        await page.locator("[data-studio-segment-select-all]").click();
    };
    const policy = page.locator("[data-studio-segment-batch-completion]");
    const generate = page.locator("[data-studio-segment-batch-generate]");
    await select();
    assert.match(await policy.innerText(), /仅跳过同参数成片/);
    await generate.click();
    await page.getByText(/已提交 1 段视频生成，1 段复用已有成片/).waitFor();
    await page.locator('[data-segment="unfinished"] [data-studio-segment-dispatch="scheduled"]').waitFor();
    await page.locator('[data-segment="finished"] [data-studio-segment-dispatch="reused"]').waitFor();
    assert.equal(submissions[0].command.skipCompleted, true);
    assert.deepEqual(submissions[0].targets, targets);
    await select();
    await page.locator("[data-studio-segment-batch-resolution]").click();
    await page.getByRole("menuitem", { name: /1080/i }).click();
    await generate.click();
    await page.getByText(/已提交 2 段视频生成/).waitFor();
    assert.equal(submissions[1].command.params.resolution, "1080p");
    await page.locator('[data-segment="finished"] [data-studio-segment-dispatch="scheduled"]').waitFor();
    assert.equal(submissions[1].command.skipCompleted, true);
    assert.deepEqual(submissions[1].targets, targets);
    await select();
    await policy.click();
    await page.getByRole("menuitem", { name: "重新生成全部所选段" }).click();
    assert.match(await policy.innerText(), /包含已有成片/);
    await generate.click();
    const dialog = page.getByRole("dialog").filter({ hasText: "重新生成所选的 2 段？" });
    await dialog.getByRole("button", { name: /^取\s*消$/ }).click();
    assert.equal(submissions.length, 2, "Cancelling re-shoot must not submit any additional generation");
    await generate.click();
    await dialog.getByRole("button", { name: "确认重新生成", exact: true }).click();
    await page.getByText(/已提交 2 段强制重拍/).waitFor();
    assert.equal(submissions.length, 3);
    assert.equal(submissions[2].command.skipCompleted, false);
    assert.equal(submissions[2].command.forceRegenerate, true);
    assert.deepEqual(submissions[2].targets, targets);
    assert.equal(checks.length, submissions.length);
    for (const [i, submission] of submissions.entries()) {
        const { skipCompleted, forceRegenerate, params, expectedPlanHash } = submission.command;
        assert.deepEqual(JSON.parse(JSON.stringify({ skipCompleted, forceRegenerate, params })), checks[i].execution);
        assert.equal(expectedPlanHash, checks[i].planHash);
    }
    console.log("Chromium: mixed batch skips completed normally; opt-in re-shoot submits exactly the selected Clips after confirmation.");
}
