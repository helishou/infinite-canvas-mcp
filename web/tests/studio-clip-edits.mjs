import assert from "node:assert/strict";
import { clipReferencePolicyBaseline } from "@basketikun/canvas-agent/reference-contract";

// Actual Studio editor, intercepted HTTP. Deliberately change independent source and canvas revisions.
export async function checkStudioClipEdits(page, origin) {
    let rejectedText;
    const target = "formal", id = "clip", canvas = "canvas0", episode = "ep0";
    const original = { id: "scene-slot", assetId: "asset-scene", label: "布景 A", role: "scene", usage: "reference",
        enabled: true, mediaType: "image", storageKey: "image:a", url: "/media/a" };
    const clip = { id, productionClipProjection: { targetId: target }, prompt: "现场原文 <Picture 1>", referenceBindings: [original], referenceOrder: [original.id] };
    const source = { shots: [{ id: "shot", visual: "布景", duration_frames: 96 }], segments: [{ id: target, shot_ids: ["shot"] }] };
    let revision = 4, canvasRevision = 10, posts = 0, promptWrites = 0;
    let lookWrites = 0, lookPrepares = 0, pendingLook, serverLook = "shown";
    const lookBinding = { id: "character-slot", assetId: "muli", role: "character", usage: "reference",
        enabled: true, mediaType: "image", storageKey: "image:white", subjectId: "muli", sourceNodeId: "character" };
    const lookRole = { id: "character", type: "character", metadata: { characterImages: [
        { storageKey: "image:white", outfit: "白衣" }, { storageKey: "image:blue", outfit: "蓝衣" }, { storageKey: "image:black", outfit: "黑衣" },
    ] } };
    const production = () => ({ episodeId: episode, revision, draft: { director: { source }, clipGroups: [{ id: target, nodeId: "h3", segmentId: id, shotIds: ["shot"] }] } });
    const project = () => ({ id: canvas, revision: canvasRevision, nodes: [
        { id: "h3", type: "minimax-h3:video", metadata: { segments: [clip] } },
        { id: "b", type: "image", metadata: { title: "替换镜头", storageKey: "image:b" } },
        { id: "c", type: "image", metadata: { title: "第二张候选", storageKey: "image:c" } },
        lookRole,
    ] });
    await page.route("**/*", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        let json;
        if (path === "/drama/episodes/ep0/production") json = { production: production() };
        if (path === "/drama/episodes/ep0") json = { canvas: project() };
        if (path === "/canvas/projects/canvas0") json = { project: project() };
        if (path === "/drama/episodes/ep0/production/ops") {
            const { expectedRevision, ops: [op] } = req.postDataJSON();
            if (op.type === "set_segment_subject_look") {
                lookWrites++;
                assert.equal(op.segmentId, target); assert.equal(op.subjectId, "muli");
                if (op.lookBaseline.shots.shot !== serverLook) {
                    assert.equal(lookWrites, 1);
                    // Another author saved a look. Refresh shows that choice; only a new click may replace it.
                    lookBinding.storageKey = "image:black";
                    clip.productionClipProjection.lookBaselines.muli.shot = serverLook;
                    revision++; canvasRevision++;
                    return route.fulfill({ status: 409, json: { code: "SEGMENT_LOOK_CONFLICT", error: "lookBaseline: SEGMENT_LOOK_CONFLICT" } });
                }
                assert.equal(op.fromStorageKey, "image:black");
                assert.equal(op.storageKey, "image:blue");
                pendingLook = op.storageKey;
                revision++;
                return route.fulfill({ json: { ok: true, production: production() } });
            }
            posts++;
            assert.equal(op.canvasEdit.nodeId, "h3"); assert.equal(op.canvasEdit.segmentId, id);
            assert.match(op.referenceBaseline, /^[0-9a-f]{64}$/);
            if (op.referenceBaseline !== clipReferencePolicyBaseline(clip, source.segments[0]))
                return route.fulfill({ status: 409, json: { code: "REVISION_CONFLICT", error: "本段参考已变化" } });
            const before = source.segments[0].referenceOverrides || {};
            if (op.additionsMode === "append") {
                assert.equal(op.order, undefined); assert.equal(op.disabled, undefined); assert.equal(op.mode, undefined);
                clip.referenceBindings.push(...op.additions); clip.referenceOrder = clip.referenceBindings.map(row => row.id);
                source.segments[0].referenceOverrides = { ...before, additions: [...before.additions, ...op.additions] };
            } else if (op.additionsMode === "replace") {
                const added = op.additions.find(r => r.id === original.id);
                assert.deepEqual(op.excluded.map(r => r.id), [original.id]);
                clip.referenceBindings = added ? [added] : []; clip.referenceOrder = op.order;
                source.segments[0].referenceOverrides = { mode: op.mode, order: op.order, additions: op.additions, excluded: op.excluded };
            } else {
                const auto = op.mode === "auto";
                const order = auto ? clip.referenceBindings.map(row => row.id) : op.order;
                const disabled = auto ? [] : op.disabled;
                clip.referenceOrder = order;
                clip.referenceBindings = order.map(id => ({ ...clip.referenceBindings.find(row => row.id === id), enabled: !disabled.includes(id) }));
                source.segments[0].referenceOverrides = { ...before, mode: op.mode, order: auto ? [] : order, disabled };
            }
            revision++; canvasRevision++;
            json = { production: production() };
        }
        if (path === "/drama/episodes/ep0/production/prepare-targets") {
            lookPrepares++;
            assert.deepEqual(req.postDataJSON().targets, ["segment:" + target]);
            if (pendingLook) {
                assert.equal(pendingLook, "image:blue");
                lookBinding.storageKey = pendingLook;
                clip.productionClipProjection.lookBaselines.muli.shot = "blue";
            }
            canvasRevision++;
            json = { production: production() };
        }
        if (path === "/canvas/projects/canvas0/ops") {
            const { operations: [op], expectedRevision, strictRevision, operationId } = req.postDataJSON();
            promptWrites++;
            assert.equal(op.nodeId, "h3"); assert.equal(op.segmentId, id); assert.equal(strictRevision, true);
            assert.equal(expectedRevision, canvasRevision);
            if (promptWrites === 1) {
                rejectedText = op.patch.prompt; canvasRevision++; clip.prompt = "提交前一刻的版本";
                return route.fulfill({ status: 409, json: { code: "REVISION_CONFLICT", error: "画布版本已变化" } });
            }
            Object.assign(clip, op.patch); canvasRevision++;
            json = { revision: canvasRevision, operationId, operationResults: [{ ok: true, updatedSegmentIds: [id] }] };
        }
        if (!json) return route.fallback();
        return route.fulfill({ json: { ok: true, ...json } });
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0");
    await page.locator('[data-studio-panel="script"]').waitFor({ timeout: 180000 });
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-open-segment-title]").first().click();
    const policy = page.locator("[data-studio-segment-reference-policy]");
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    const remove = policy.locator("[data-studio-ref-remove]");
    const editor = page.locator("[data-studio-prompt-editor-wrap] [contenteditable=true]");
    const draft = "保留未保存的分镜正文 <Picture 1>";
    await editor.fill(draft);
    await page.locator('[data-studio-editor-tab="references"]').click();
    await policy.locator("[data-studio-ref-replace]").click();
    const picker = page.locator("[data-studio-ref-manage-modal]");
    await page.locator('[data-studio-ref-manage-item="image:b"]').click();
    clip.referenceBindings[0] = { ...original, label: "另一位作者修改的槽位" };
    revision++; canvasRevision++; // Actual target change after the picker opened.
    await page.locator("[data-studio-ref-manage-apply]").click();
    await picker.getByRole("alert").filter({ hasText: "本段参考已变化" }).waitFor();
    assert.equal(clip.referenceBindings[0].storageKey, original.storageKey);
    await picker.getByRole("button", { name: /核对当前参考/ }).click();
    revision++; canvasRevision++; // Another Clip changes. Our reviewed slot is still the same.
    await page.locator("[data-studio-ref-manage-apply]").click();
    await picker.waitFor({ state: "hidden" });
    assert.equal(clip.referenceBindings[0].storageKey, "image:b");
    await remove.click();
    await remove.waitFor({ state: "hidden" });
    assert.equal(clip.referenceBindings.length, 0);
    assert.equal(await editor.textContent(), draft);
    assert.equal(clip.prompt, "现场原文 <Picture 1>");
    assert.equal(promptWrites, 0, "editing references must never save the dirty prompt");
    await page.locator("[data-studio-seg-manage-refs]").click();
    await picker.locator('[data-studio-ref-manage-item="image:b"]').click();
    await picker.locator('[data-studio-ref-manage-item="image:c"]').click();
    await picker.locator("[data-studio-ref-manage-apply]").click();
    await picker.waitFor({ state: "hidden" });
    const row = id => policy.locator('[data-studio-ref-card="binding-image:' + id + '"]');
    await row("b").locator("[data-studio-ref-move-down]").click();
    await page.waitForFunction(() => document.querySelector('[data-studio-ref-groups] [data-studio-ref-card]')?.getAttribute("data-studio-ref-card") === "binding-image:c");
    await row("c").locator("[data-studio-ref-toggle]").click();
    await row("c").locator('[data-studio-ref-toggle][aria-pressed="false"]').waitFor();
    await policy.locator("[data-studio-refs-restore-auto]").click();
    await row("c").locator('[data-studio-ref-toggle][aria-pressed="true"]').waitFor();
    assert.equal(source.segments[0].referenceOverrides.mode, "auto");
    assert.equal(clip.referenceBindings.length, 2); assert.equal(await editor.textContent(), draft);
    assert.equal(promptWrites, 0);
    await page.locator('[data-studio-editor-tab="prompt"]').click();
    await editor.fill("保留我的编辑"); clip.prompt = "另一位作者的正文"; canvasRevision++;
    await editor.press("Control+Enter");
    const conflict = page.locator("[data-studio-prompt-conflict]");
    await conflict.waitFor(); await conflict.locator("summary").click();
    assert.equal(await conflict.locator("pre").textContent(), clip.prompt);
    assert.equal(await editor.textContent(), "保留我的编辑");
    assert.equal(await page.locator("[data-studio-seg-restore]").count(), 0);
    assert.equal(posts, 7); assert.equal(promptWrites, 0);
    // Review the conflict, keep local input. A writer wins again between the next GET and POST;
    // the observed revision prevents even this narrow race from changing the remote prompt.
    const complete = "subject_definitions:\n一人\n\nsummary:\n缓步\n\nretention_analysis:\nN/A\n\ndetailed_description:\n[Shot 1] 缓步\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A";
    await conflict.getByRole("button").click();
    await editor.fill(complete);
    const observedDraft = await editor.textContent();
    const post = () => page.waitForResponse(res => new URL(res.url()).pathname === "/canvas/projects/canvas0/ops");
    const [rejected] = await Promise.all([post(), editor.press("Control+Enter")]);
    assert.equal(rejected.status(), 409);
    assert.equal(clip.prompt, "提交前一刻的版本"); assert.equal(await editor.textContent(), observedDraft);
    await conflict.waitFor();
    await conflict.getByRole("button").click();
    const [ack] = await Promise.all([post(), editor.press("Control+Enter")]);
    assert.equal(ack.status(), 200);
    await page.locator("[data-studio-prompt-dirty]").waitFor({ state: "hidden" });
    assert.equal(clip.prompt, rejectedText); assert.match(clip.prompt, /\[Shot 1\] 缓步/); assert.equal(promptWrites, 2);
    console.log("Studio: direct replacement/removal with a stale citation; benign revisions permitted, real slot conflict preserved; prompt draft retained across read/write races, saved only after review.");
    // Both save gestures persist the exact draft. A model cap or a not-yet-bound
    // picture describes generation readiness, not a failure to write the Clip.
    await page.evaluate(async () => {
        const { useConfigStore } = await import("/src/stores/use-config-store.ts");
        const config = useConfigStore.getState().config;
        useConfigStore.setState({ config: { ...config, videoModel: "fixture::Tiny", channels: [
            ...config.channels, { id: "fixture", name: "Fixture", kind: "local", models: [{ name: "Tiny", capability: "video", promptMaxChars: 200 }] },
        ] } });
    });
    const long = complete.replace("缓步", "走过雨巷。".repeat(55));
    await editor.fill(long);
    await page.locator("[data-studio-prompt-over-model-limit]").waitFor();
    const [longAck] = await Promise.all([post(), editor.press("Control+Enter")]);
    assert.equal(longAck.status(), 200);
    await page.locator("[data-studio-prompt-dirty]").waitFor({ state: "hidden" });
    assert.equal(clip.prompt, long);
    const missing = complete.replace("[Shot 1] 缓步", "[Shot 1] 看向 <Picture 9> 的石桥");
    await editor.fill(missing);
    await page.locator("[data-studio-prompt-invalid-ref]").waitFor();
    const [missingAck] = await Promise.all([post(), page.locator("[data-studio-seg-save]").click()]);
    assert.equal(missingAck.status(), 200);
    await page.locator("[data-studio-prompt-dirty]").waitFor({ state: "hidden" });
    assert.equal(clip.prompt, missing);
    assert.equal(promptWrites, 4);
    source.subject_registry = [{ id: "muli", kind: "character", pictureBindings: [{ sourceNode: { nodeId: "character" } }] }];
    clip.referenceBindings = [lookBinding]; clip.referenceOrder = [lookBinding.id];
    clip.productionClipProjection.lookBaselines = { muli: { shot: "shown" } };
    serverLook = "other-author"; revision++; canvasRevision++;
    // Reload with an outdated projection, then verify the open editor recovers from a real 409 response.
    await page.reload();
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.locator("[data-studio-open-segment-title]").first().click();
    await page.locator('[data-studio-editor-tab="references"]').click();
    const look = policy.locator("[data-studio-ref-look]");
    await look.selectOption("same::muli::image:blue");
    await page.getByText("本段参考已同步，请核对当前造型后再选一次。", { exact: true }).waitFor();
    assert.equal(await look.inputValue(), "same::muli::image:black");
    assert.equal(lookWrites, 1); assert.equal(lookPrepares, 1);
    await look.selectOption("same::muli::image:blue");
    await page.getByText("已更换本段造型", { exact: true }).waitFor();
    assert.equal(await look.inputValue(), "same::muli::image:blue");
    assert.equal(lookWrites, 2); assert.equal(lookPrepares, 2);
    console.log("Studio: outfit 409 refreshes without overwrite; a new explicit choice succeeds with the refreshed look and baseline.");
}
