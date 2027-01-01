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
    const canvas = { revision: 23, nodes: [{
        id: "test-h3", type: "minimax-h3:video", metadata: {
            segments: targets.map(({ segmentId }, i) => ({
                id: segmentId, duration: 2, prompt: "摄影机逐渐推近",
                productionClipProjection: { targetId: ids[i] },
                ...(i === 1 ? { status: "completed", resultStorageKey: "video:finished" } : {}),
            })),
        },
    }] };
    const single = [];
    const submissions = [], checks = [], resolutionSaves = [], calls = [];
    const savedTiers = new Map();
    await page.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        assert.ok(!url.pathname.match(/\/folder-projects\/[^/]+\/(?:preview|run|batch-preview|batch-run|production\/start)$/), "database projects must not call file execution");
        if (url.pathname.endsWith("/segments/generate")) {
            single.push(request.postDataJSON());
            return route.fulfill({ json: { ok: true, requested: 1, created: 1, reused: 0 } });
        }
        if (url.origin === origin && request.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        const data = { ok: true, projects: [], assets: [], tasks: [], versions: [], folders: [{ id: "demo", name: "Studio Demo", isDrama: true }],
            lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } };
        if (url.pathname === "/drama/projects/demo/episodes") data.episodes = [{ id: "ep0", canvasId: "canvas0", episodeNumber: 1, title: "Episode 1", fullPlot: "A scene" }];
        if (url.pathname === "/drama/episodes/ep0") data.canvas = canvas;
        if (url.pathname === "/canvas/projects/canvas0") data.project = canvas;
        if (url.pathname === "/drama/episodes/ep0/production") data.production = { episodeId: "ep0", revision: 1, draft: { director: { source } } };
        if (url.pathname === "/drama/episodes/ep0/production/segment-video-resolution") {
            assert.equal(request.method(), "POST");
            const input = request.postDataJSON();
            assert.deepEqual(input.targetIds, ids, "only the selected formal targets are saved");
            assert.equal(input.expectedCanvasRevision, canvas.revision, "save uses current canvas revision");
            assert.equal(input.tier, "1080p");
            assert.ok(input.operationId);
            assert.ok(!resolutionSaves.some(save => save.operationId === input.operationId));
            const applied = input.targetIds.filter(id => savedTiers.get(id) !== input.tier);
            if (applied.length) {
                for (const id of applied) savedTiers.set(id, input.tier);
                canvas.revision++;
            }
            resolutionSaves.push({ ...input, applied });
            calls.push("save-resolution");
            // Same reply as saveStudioClipVideoResolutions: a repeat of the
            // same tier is a no-op, without creating media or changing revision.
            Object.assign(data, { mediaSubmitted: false, applied, fallback: [] });
        }
        if (url.pathname === "/drama/episodes/ep0/prerun") {
            const input = request.postDataJSON();
            if (input.execution?.params?.resolution) {
                assert.deepEqual([...savedTiers], ids.map(id => [id, input.execution.params.resolution]),
                    "the requested tier is persisted before checking the input fingerprint");
            } else assert.equal(savedTiers.size, 0, "default tier must not overwrite saved parameters");
            calls.push("prerun");
            const planHash = createHash("sha256").update(JSON.stringify({ ...input, canvasRevision: canvas.revision, savedTiers: [...savedTiers] })).digest("hex");
            checks.push({ ...input, planHash });
            Object.assign(data, { episodeId: "ep0", total: input.targets.length, failed: 0, warnings: 0, notes: [], next: "", summary: "", planHash,
                items: input.targets.map((target, index) => ({ ...target, index, status: "ok" })) });
        }
        if (url.pathname === "/canvas/generation/batch") {
            const requestBody = request.postDataJSON();
            submissions.push(requestBody);
            calls.push("generation");
            data.tasks = [{ ...targets[0], segmentIds: targets.map(item => item.segmentId), taskId: "task-" + submissions.length,
                plans: requestBody.command.skipCompleted && !requestBody.command.params?.resolution ? 1 : 2,
                outcomes: targets.map((target, i) => ({ ...target, status: i === 1 && requestBody.command.skipCompleted && !requestBody.command.params?.resolution ? "reused" : "scheduled" })),
            }];
            data.failures = [];
        }
        return route.fulfill({ json: data });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor({timeout:60000});
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.getByTitle("提交本段视频生成", { exact: true }).first().click();
    await page.getByText(/已提交本段视频生成/).waitFor();
    assert.deepEqual(single, [{ episodeId: "ep0", segmentIds: ["unfinished"], manualSavedInput: true }]);
    await page.locator("[data-studio-segment-clear-selection]").click();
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
    await page.locator('[data-segment="unfinished"][data-studio-segment-dispatch="scheduled"]').waitFor();
    await page.locator('[data-segment="finished"] [data-studio-segment-dispatch="reused"]').waitFor();
    assert.equal(submissions[0].command.skipCompleted, true);
    assert.deepEqual(submissions[0].targets, targets);
    assert.equal(resolutionSaves.length, 0);
    assert.equal(canvas.revision, 23);
    await select();
    await page.locator("[data-studio-segment-batch-resolution]").click();
    await page.getByRole("menuitem", { name: /1080/i }).click();
    await generate.click();
    await page.getByText(/已提交 2 段视频生成/).waitFor();
    assert.equal(submissions[1].command.params.resolution, "1080p");
    await page.locator('[data-segment="finished"][data-studio-segment-dispatch="scheduled"]').waitFor();
    assert.equal(submissions[1].command.skipCompleted, true);
    assert.deepEqual(submissions[1].targets, targets);
    assert.equal(resolutionSaves.length, 1);
    assert.deepEqual(resolutionSaves[0].applied, ids);
    assert.equal(canvas.revision, 24);
    await select();
    await policy.click();
    await page.getByRole("menuitem", { name: "重新生成全部所选段" }).click();
    assert.match(await policy.innerText(), /包含已有成片/);
    await generate.click();
    const dialog = page.getByRole("dialog").filter({ hasText: "重新生成所选的 2 段？" });
    await dialog.getByRole("button", { name: /^取\s*消$/ }).click();
    assert.equal(submissions.length, 2, "Cancelling re-shoot must not submit any additional generation");
    assert.equal(resolutionSaves.length, 1, "Cancelling re-shoot must not save anything");
    await generate.click();
    await dialog.getByRole("button", { name: "确认重新生成", exact: true }).click();
    await page.getByText(/已提交 2 段强制重拍/).waitFor();
    assert.equal(submissions.length, 3);
    assert.equal(submissions[2].command.skipCompleted, false);
    assert.equal(submissions[2].command.forceRegenerate, true);
    assert.deepEqual(submissions[2].targets, targets);
    assert.equal(checks.length, submissions.length);
    assert.deepEqual(resolutionSaves.map(save => ({ revision: save.expectedCanvasRevision, applied: save.applied })),
        [{ revision: 23, applied: ids }, { revision: 24, applied: [] }]);
    assert.equal(canvas.revision, 24, "Repeated selection of this tier is idempotent");
    assert.deepEqual(calls, ["prerun", "generation", "save-resolution", "prerun", "generation", "save-resolution", "prerun", "generation"]);
    for (const [i, submission] of submissions.entries()) {
        const { skipCompleted, forceRegenerate, params, expectedPlanHash, manualSavedInput } = submission.command;
        assert.equal(manualSavedInput, true, "explicit Studio action must keep the manual execution intent");
        assert.deepEqual(JSON.parse(JSON.stringify({ skipCompleted, forceRegenerate, params, manualSavedInput })), checks[i].execution);
        assert.equal(expectedPlanHash, checks[i].planHash);
    }
    console.log("Chromium: same-parameter reuse, persisted changed resolution before prerun, and exact opt-in re-shoot after confirmation passed.");
}
