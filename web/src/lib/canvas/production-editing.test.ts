import assert from "node:assert/strict";
import { Modal } from "antd";
import test from "node:test";
import { clipReferenceEditFingerprint, clipReferencePolicyBaseline } from "@basketikun/canvas-agent/reference-contract";
import { buildDirectorClipStoryboardOperation, createProductionEditing, sourceSegmentForCanvasClip } from "./production-editing";
import i18n from "@/i18n";
import { BackendApiError } from "@/services/backend-api";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { CanvasNodeData } from "@/types/canvas";
const input = { nodeId: "H3", segmentId: "canvas-clip", prompt: "A changed action.", artifactId: "ART", sourceHash: "source", basePromptHash: "prompt" };
const node = (): CanvasNodeData => ({ id: "H3", type: "minimax-h3:video", title: "H3", position: { x: 0, y: 0 }, width: 500, height: 400,
    metadata: { segments: [{ id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_C4", promptAssemblyVersion: 2, artifactId: "ART", sourceHash: "source", promptHash: "prompt" } }] } });
const formalDirector = (): DirectorProduction => ({
    source: {
        fps_num: 24, fps_den: 1, asset_plan: [{ asset_id: "FRAME", kind: "keyframe" }],
        segments: [{ id: "SOURCE_C4", start_frame: 0, end_frame: 24, shot_ids: ["s1", "s2"] }],
        shots: [
            { id: "s1", source_scene_id: "SC1", timeline_id: "TL1", story_order: 0, start_frame: 0, end_frame: 12, title: "One" },
            { id: "s2", source_scene_id: "SC1", timeline_id: "TL1", story_order: 1, start_frame: 12, end_frame: 24, title: "Two" },
        ],
    },
    assets: { FRAME: { nodeId: "FRAME_NODE", storageKey: "frame.png", version: "v1", status: "generated" } },
    shotInputs: { s1: { keyframePolicy: "none", assetIds: [] }, s2: { keyframePolicy: "none", assetIds: [] } },
} as unknown as DirectorProduction);
const formalV2Director = (): DirectorProduction => ({
    source: {
        prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, scene_registry: [], script_scenes: [], asset_plan: [],
        segments: [{ id: "SOURCE_V2", shot_ids: ["v2a", "v2b"], mode: "Ref2VA" }],
        shots: [
            { id: "v2a", timeline_id: "TL", story_order: 0, duration_frames: 24, subject_usages: [], keyframes: [], utterance_refs: [] },
            { id: "v2b", timeline_id: "TL", story_order: 1, duration_frames: 24, subject_usages: [], keyframes: [], utterance_refs: [] },
        ],
    }, assets: {}, shotInputs: { v2a: { keyframePolicy: "none", assetIds: [] }, v2b: { keyframePolicy: "none", assetIds: [] } },
} as unknown as DirectorProduction);

test("storyboard replacement and clearing edit the workbench opening keyframe regardless of its ID", () => {
    const director = formalV2Director();
    const source = director.source as Record<string, any>;
    const authored = { id: "KF-v2a-WORKBENCH", assetId: "old", anchor: "opening", requiredForSubmission: true,
        subjectIds: [], retain: ["构图"], exclude: [], sourceNode: { projectId: "canvas", nodeId: "OLD" } };
    source.shots[0].keyframes = [authored, { id: "composition", anchor: "composition", requiredForSubmission: false }];
    const request = { nodeId: "H3", segmentId: "canvas-clip", segment: {
        id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_V2" },
        storyboardShots: [{ id: "v2a", duration: 1, referenceBindingId: "slot" }, { id: "v2b", duration: 1 }],
        referenceBindings: [{ id: "slot", role: "storyboard", mediaType: "image", sourceNodeId: "NEW", storageKey: "image:new" }],
    } };
    const replace = buildDirectorClipStoryboardOperation(director, "SOURCE_V2", request, undefined, "canvas");
    if (replace.type !== "replace_director_clip_storyboard") throw new Error("wrong operation");
    const frames = (replace.shots[0] as any).keyframes;
    assert.equal(frames.length, 2);
    assert.equal(frames[0].id, authored.id);
    assert.equal(frames[0].sourceNode.nodeId, "NEW");
    assert.deepEqual(frames[0].retain, ["构图"]);
    const clear = buildDirectorClipStoryboardOperation(director, "SOURCE_V2", { ...request, segment: {
        ...request.segment, storyboardShots: [{ id: "v2a", duration: 1 }, { id: "v2b", duration: 1 }],
    } }, request.segment, "canvas");
    if (clear.type !== "replace_director_clip_storyboard") throw new Error("wrong operation");
    assert.deepEqual((clear.shots[0] as any).keyframes.map((frame: any) => frame.id), ["composition"]);
    assert.equal((source.shots[0].keyframes[0]).sourceNode.nodeId, "OLD");
});

const leaseResponse = () => Response.json({ lease: { active: true, owned: true, expiresAt: Date.now() + 600_000 } });

test("canvas prompt reverse synchronization awaits persistence and posts the structured edit", async t => {
    const order: string[] = [], writes: Array<{ path: string; body: any }> = [], current = node();
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.includes("/draft-sessions/")) return leaseResponse();
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ ok: true, project: { revision: 3, nodes: [current] } });
        if (path.endsWith("/drama/episodes/ep/production")) return Response.json({ ok: true, production: { revision: 7, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) { writes.push({ path, body: JSON.parse(String(init?.body)) }); return Response.json({ ok: true, production: {} }); }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => current, async () => { order.push("flush"); });
    assert.deepEqual(await service.reverseSyncPrompt(input), { sourceSaved: true });
    assert.deepEqual(order, ["flush"]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, "/drama/episodes/ep/production/ops");
    assert.deepEqual(writes[0].body.ops, [{ type: "reverse_sync_director_prompt", segmentId: "SOURCE_C4", artifactId: "ART",
        sourceHash: "source", basePromptHash: "prompt", prompt: "A changed action.", canvasRevision: 3 }]);
});

test("changed compiled identities fail visibly without a source write", async () => {
    const current = node(), service = createProductionEditing("missing", () => current, async () => {});
    await assert.rejects(service.reverseSyncPrompt({ ...input, basePromptHash: "stale" }), /PROMPT_REVERSE_SYNC_BASELINE_MISMATCH/);
});

test("storyboard writeback resolves its exact production owner without a mounted editor", async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    const live = node();
    const projection = live.metadata!.segments![0].productionClipProjection;
    const request = { nodeId: "H3", segmentId: "canvas-clip", baselineSegment: live.metadata!.segments![0], segment: {
        id: "canvas-clip", productionClipProjection: projection,
        storyboardShots: [{ id: "s1", duration: .5 }, { id: "s2", duration: .5 }],
    } };
    let owner: Record<string, string> | undefined = { kind: "episode", id: "ep" };
    const writes: Array<{ path: string; body: any }> = [];
    globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.includes("/draft-sessions/")) return leaseResponse();
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner } });
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ ok: true, project: { revision: 3, nodes: [live] } });
        if (path.endsWith("/storyboard-track")) return Response.json({ ok: true, tracks: {} });
        if (path.endsWith("/production")) return Response.json({ ok: true, production: { revision: 7, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) {
            writes.push({ path, body: JSON.parse(String(init?.body)) });
            return Response.json({ ok: true, production: {} });
        }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => live, async () => {});
    assert.equal((await service.replaceStoryboardTrack(request)).sourceSaved, true);
    assert.equal(writes[0].path, "/drama/episodes/ep/production/ops");
    assert.equal(writes[0].body.expectedRevision, 7);
    assert.deepEqual(writes[0].body.ops[0].canvasEdit, { projectId: "canvas", nodeId: "H3", segmentId: "canvas-clip", expectedCanvasRevision: 3 });
    owner = { kind: "canvas", id: "canvas" };
    assert.equal((await service.replaceStoryboardTrack(request)).sourceSaved, true);
    assert.equal(writes[1].path, "/canvas/projects/canvas/production/ops");
    owner = undefined;
    await assert.rejects(service.replaceStoryboardTrack(request), /PRODUCTION_CANVAS_OWNER_MISSING/);
    await assert.rejects(service.replaceStoryboardTrack({ ...request, segment: { ...request.segment, productionClipProjection: { targetId: "OTHER" } } }), /PROJECTION_MISMATCH/);
    assert.equal(writes.length, 2);
});

test("storyboard writeback patches only edited shots after a concurrent Studio change", async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    const live = node();
    const clip = live.metadata!.segments![0];
    const image = (id: string, storageKey: string) => ({ id, assetId: id, label: id, role: "storyboard", mediaType: "image", enabled: true, storageKey });
    const shots = [{ id: "s1", duration: .5, referenceBindingId: "one" }, { id: "s2", duration: .5, referenceBindingId: "two" }];
    const baselineSegment = { ...clip, storyboardShots: shots, referenceBindings: [image("one", "first.png"), image("two", "second.png")] };
    const segment = { ...baselineSegment, storyboardShots: [shots[0], { id: "s2", duration: .5 }], referenceBindings: [image("one", "first.png")] };
    let latest = baselineSegment.referenceBindings;
    let conflict = false;
    const writes: any[] = [];
    globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/production-context")) return Response.json({ context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ project: { revision: 3, nodes: [live] } });
        if (path.endsWith("/production")) return Response.json({ production: { revision: 10, draft: { director: formalDirector() } } });
        if (path.endsWith("/storyboard-track")) return Response.json({ tracks: { "canvas-clip": { storyboardShots: shots, referenceBindings: latest, duration: 1 } } });
        if (path.endsWith("/ops")) { writes.push(JSON.parse(String(init!.body))); return Response.json({ production: {} }); }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => live, async () => {
        latest = [image("one", "new-first.png"), image("two", conflict ? "new-second.png" : "second.png")];
    });
    assert.equal((await service.replaceStoryboardTrack({ nodeId: "H3", segmentId: String(clip.id), baselineSegment, segment })).sourceSaved, true);
    const [op] = writes[0].ops;
    assert.equal(writes[0].expectedRevision, 10);
    assert.equal(op.patch, true);
    assert.deepEqual(op.shots.map((shot: { id: string }) => shot.id), ["s2"]);
    assert.deepEqual(Object.keys(op.shotInputs), ["s2"]);
    assert.deepEqual(op.removedStoryboardBindingIds, ["two"]);
    assert.equal(op.segment, undefined);
    conflict = true;
    await assert.rejects(service.replaceStoryboardTrack({ nodeId: "H3", segmentId: String(clip.id), baselineSegment, segment }),
        /分镜已在别处修改|storyboard changed elsewhere/i);
    assert.equal(writes.length, 1);
});
test("removing a legacy Clip anchor posts a frame-only edit once and explains the old validator rejection", async t => {
    const originalFetch = globalThis.fetch;
    const originalLanguage = i18n.language;
    t.after(async () => { globalThis.fetch = originalFetch; await i18n.changeLanguage(originalLanguage); });
    await i18n.changeLanguage("zh-CN");
    const live = node();
    const first = { id: "legacy-frame", assetId: "asset", mediaType: "image", role: "other", usage: "first_frame", storageKey: "frame.png" };
    const baseline = { ...live.metadata!.segments![0], referenceBindings: [first], storyboardShots: [{ id: "s1", duration: 1 }] };
    live.metadata!.segments![0] = baseline;
    const after = { ...baseline, referenceBindings: [] };
    const posts: any[] = [];
    const oldIssue = { code: "too_small", minimum: 1, type: "array", path: ["ops", 0, "shots"], message: "Array must contain at least 1 element(s)" };
    let issue: object | undefined = oldIssue;
    globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/production-context")) return Response.json({ context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ project: { revision: 3, nodes: [live] } });
        if (path.endsWith("/storyboard-track")) return Response.json({ tracks: {} });
        if (path.endsWith("/production")) return Response.json({ production: { revision: 7, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) {
            posts.push(JSON.parse(String(init?.body)));
            return issue ? Response.json({ error: JSON.stringify([issue]) }, { status: 400 }) : Response.json({ ok: true });
        }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => live, async () => {});
    const edit = () => service.replaceStoryboardTrack({ nodeId: "H3", segmentId: "canvas-clip", baselineSegment: baseline, segment: after, readBackSegment: false });
    await assert.rejects(edit, /前后端版本不一致/);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].expectedRevision, 7);
    assert.deepEqual(posts[0].ops, [{ type: "replace_director_clip_storyboard", segmentId: "SOURCE_C4",
        patch: true, shots: [], removedStoryboardBindingIds: [first.id],
        canvasEdit: { projectId: "canvas", nodeId: "H3", segmentId: "canvas-clip", expectedCanvasRevision: 3 } }]);
    issue = { ...oldIssue, minimum: 2 };
    await assert.rejects(edit, error => error instanceof BackendApiError);
    assert.equal(posts.length, 2);
    issue = undefined;
    assert.equal((await edit()).sourceSaved, true);
    assert.equal(posts.length, 3);
});

test("H3 owner edit translates only the exact old canvasEdit validator rejection, without retrying", async t => {
    const originalFetch = globalThis.fetch;
    const originalLanguage = i18n.language;
    t.after(async () => { globalThis.fetch = originalFetch; await i18n.changeLanguage(originalLanguage); });
    const live = node();
    const service = createProductionEditing("canvas", () => live, async () => {});
    const calls: Array<{ path: string; method: string | undefined; payload: any }> = [];
    const issue = { code: "unrecognized_keys", path: ["ops", 0], keys: ["canvasEdit"],
        message: "Unrecognized key(s) in object: 'canvasEdit'" };
    let responseStatus = 400, responseBody: unknown;
    globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        calls.push({ path, method: init?.method, payload: init?.body ? JSON.parse(String(init.body)) : null });
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ ok: true, project: { revision: 3, nodes: [live] } });
        if (path.endsWith("/storyboard-track")) return Response.json({ ok: true, tracks: {} });
        if (path.endsWith("/production")) return Response.json({ ok: true, production: { revision: 7, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) return Response.json(responseBody, { status: responseStatus });
        throw new Error("unexpected path " + path);
    };
    const referenceRequest = { nodeId: "H3", segmentId: "canvas-clip", targetId: "SOURCE_C4", referenceBaseline: clipReferenceEditFingerprint(live.metadata!.segments![0]), order: ["r1"], additions: [{ id: "r1" }] };
    const storyboardRequest = { nodeId: "H3", segmentId: "canvas-clip", baselineSegment: live.metadata!.segments![0], segment: {
        id: "canvas-clip", productionClipProjection: live.metadata!.segments![0].productionClipProjection,
        storyboardShots: [{ id: "s1", duration: .5 }, { id: "s2", duration: .5 }],
    } };
    const entries = [
        { lang: "zh-CN", body: { error: JSON.stringify([issue]) }, method: () => service.setSegmentReferencePolicy!(referenceRequest), text: /前后端版本不一致/ },
        { lang: "en-US", body: { diagnostics: [{ ...issue, code: "INVALID_SCHEMA", path: "ops.0" }] }, method: () => service.replaceStoryboardTrack(storyboardRequest), text: /frontend and Backend versions do not match/ },
    ];
    for (const { lang, body, method, text } of entries) {
        await i18n.changeLanguage(lang);
        responseBody = body;
        calls.length = 0;
        const before = structuredClone(live);
        await assert.rejects(method, error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, text);
            assert.ok(error.cause instanceof BackendApiError);
            assert.equal(error.cause.status, 400);
            assert.equal(error.cause.details.path, "/drama/episodes/ep/production/ops");
            return true;
        });
        assert.deepEqual(live, before);
        const posts = calls.filter(call => call.method === "POST");
        assert.equal(posts.length, 1);
        assert.equal(posts[0].payload.expectedRevision, 7);
        assert.deepEqual(posts[0].payload.ops[0].canvasEdit, { projectId: "canvas", nodeId: "H3", segmentId: "canvas-clip", expectedCanvasRevision: 3 });
    }
    for (const [status, issues] of [
        [403, [issue]], [409, [issue]],
        [400, [{ ...issue, path: ["ops", 1] }]],
        [400, [{ ...issue, path: ["ops", 0, "canvasEdit"] }]],
        [400, [{ ...issue, keys: ["canvasEdit", "other"] }]],
        [400, [issue, { code: "invalid_type", path: ["ops", 0, "segmentId"] }]],
        [400, [{ code: "invalid_type", path: ["ops", 0, "canvasEdit"] }]],
    ] as const) {
        responseStatus = status;
        responseBody = { error: JSON.stringify(issues) };
        calls.length = 0;
        await assert.rejects(() => service.setSegmentReferencePolicy!(referenceRequest), error => error instanceof BackendApiError && error.status === status);
        assert.equal(calls.filter(call => call.method === "POST").length, 1);
    }
});

test("H3 continuation settings write formal boundary operations directly", async t => {
    const order: string[] = [], writes: any[] = [], current = node();
    const productionDirector = { source: { segments: [{ id: "SOURCE_C4", shot_ids: ["s1"] }, { id: "SOURCE_C5", shot_ids: ["s2"] }], shots: [] }, boundaries: [] };
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.includes("/draft-sessions/")) return leaseResponse();
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/drama/episodes/ep/production")) return Response.json({ ok: true, production: { revision: 7, draft: { director: productionDirector } } });
        if (path.endsWith("/ops")) { writes.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, production: {} }); }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => current, async () => { order.push("flush"); });
    assert.deepEqual(await service.setContinuationBoundary({ nodeId: "H3", segmentId: "canvas-clip", tailFrameContinuation: true, motionContextEnabled: false }), { sourceSaved: true });
    assert.deepEqual(order, ["flush"]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].ops, [{ type: "set_director_boundary", boundary: {
        from: "SOURCE_C4", to: "SOURCE_C5", tailFrame: true, motionContext: false, videoContinuation: false, reason: "由 H3 Clip 设置保存续段衔接",
    } }]);
    // videoContinuation 必须穿透到边界操作（2026-11-08 修复：此前漏传导致开关永远弹回关闭）。
    await service.setContinuationBoundary({ nodeId: "H3", segmentId: "canvas-clip", tailFrameContinuation: false, motionContextEnabled: false, videoContinuation: true });
    assert.equal(writes[1].ops[0].boundary.videoContinuation, true);
    await assert.rejects(service.setContinuationBoundary({ nodeId: "H3", segmentId: "missing", tailFrameContinuation: true, motionContextEnabled: false }), /CONTINUATION_BOUNDARY_PROJECTION_MISMATCH/);
});

test("global H3 continuation settings resolve every formal Clip and submit one boundary batch", async t => {
    const order: string[] = [], writes: any[] = [], current = node();
    current.metadata!.segments!.push({ id: "canvas-clip-next", productionClipProjection: { targetId: "SOURCE_C5" } });
    const productionDirector = { source: { segments: [{ id: "SOURCE_C4", shot_ids: ["s1"] }, { id: "SOURCE_C5", shot_ids: ["s2"] }], shots: [] }, boundaries: [] };
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.includes("/draft-sessions/")) return leaseResponse();
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/drama/episodes/ep/production")) return Response.json({ ok: true, production: { revision: 7, draft: { director: productionDirector } } });
        if (path.endsWith("/ops")) { writes.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, production: {} }); }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => current, async () => { order.push("flush"); });
    assert.deepEqual(await service.setContinuationBoundaries({ nodeId: "H3", boundaries: [
        { segmentId: "canvas-clip", tailFrameContinuation: true, motionContextEnabled: false },
        { segmentId: "canvas-clip-next", tailFrameContinuation: false, motionContextEnabled: false },
    ] }), { sourceSaved: true });
    assert.deepEqual(order, ["flush"]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].ops, [{ type: "set_director_boundary", boundary: {
        from: "SOURCE_C4", to: "SOURCE_C5", tailFrame: true, motionContext: false, videoContinuation: false, reason: "由 H3 Clip 设置保存续段衔接",
    } }]);
    await assert.rejects(service.setContinuationBoundaries({ nodeId: "H3", boundaries: [
        { segmentId: "missing", tailFrameContinuation: true, motionContextEnabled: false },
    ] }), /CONTINUATION_BOUNDARY_PROJECTION_MISMATCH/);
});

test("H3 storyboard reordering, timing, new slots, and adopted images compile into formal Shot edits", () => {
    const operation = buildDirectorClipStoryboardOperation(formalDirector(), "SOURCE_C4", {
        nodeId: "H3", segmentId: "canvas-clip", segment: {
            id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_C4" },
            storyboardShots: [{ id: "s2", duration: 0.5, referenceBindingId: "frame-binding" }, { id: "s3", duration: 0.5 }],
            referenceBindings: [{ id: "frame-binding", mediaType: "image", role: "storyboard", storageKey: "frame.png", sourceNodeId: "FRAME_NODE" }],
        },
    });
    if (operation.type !== "replace_director_clip_storyboard") throw new Error("wrong operation");
    assert.ok(operation.segment, "segment 真值必须存在");
    assert.deepEqual(operation.segment.shot_ids, ["s2", "s3"]);
    assert.deepEqual(operation.shots.map(shot => [shot.id, shot.start_frame, shot.end_frame, shot.story_order]), [["s2", 0, 12, 0], ["s3", 12, 24, 1]]);
    assert.equal((operation.shotInputs?.s2 as any)?.keyframeAssetId, "FRAME");
    assert.deepEqual(operation.shotInputs?.s3, { keyframePolicy: "none", assetIds: [] });
});

test("H3 storyboard writeback preserves Prompt v2 duration_frames without inventing legacy frame windows", () => {
    const operation = buildDirectorClipStoryboardOperation(formalV2Director(), "SOURCE_V2", {
        nodeId: "H3", segmentId: "canvas-clip", segment: {
            id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_V2" },
            storyboardShots: [{ id: "v2b", duration: 0.5 }, { id: "v2c", duration: 1.5 }], referenceBindings: [],
        },
    });
    if (operation.type !== "replace_director_clip_storyboard") throw new Error("wrong operation");
    assert.deepEqual(operation.shots.map(shot => [shot.id, shot.duration_frames, shot.story_order, shot.start_frame, shot.end_frame]), [["v2b", 12, 0, undefined, undefined], ["v2c", 36, 1, undefined, undefined]]);
    assert.ok(operation.segment, "segment 真值必须存在");
    assert.deepEqual(operation.segment!.shot_ids, ["v2b", "v2c"]);
});

test("H3 storyboard writeback rescales Subject appearance ranges when a rebuilt Shot changes duration", () => {
    // 画布拆分镜头后 SH-01-03 由 96 帧缩到 48 帧；克隆来的出现范围 (0,96) 必须缩放，否则
    // 「Subject 出现范围必须位于 Shot 时长内且起止递增」校验会让整个 Clip 的分镜/参考回写 400。
    const director = formalV2Director();
    (director.source as Record<string, any>).asset_plan = [{ asset_id: "FRAME", kind: "keyframe" }];
    (director as Record<string, any>).assets = { FRAME: { nodeId: "FRAME_NODE", storageKey: "k.png", version: "v1", status: "generated" } };
    (director.source as Record<string, any>).shots = [
        { id: "v2a", timeline_id: "TL", story_order: 0, duration_frames: 96, subject_usages: [{ subjectId: "SUB:1", localStartFrame: 0, localEndFrame: 96 }], keyframes: [{ id: "KF:v2a:1", localFrame: 48 }, { id: "KF:v2a:2", localFrame: 96 }], utterance_refs: [] },
        { id: "v2b", timeline_id: "TL", story_order: 1, duration_frames: 24, subject_usages: [{ subjectId: "SUB:1", localStartFrame: 12, localEndFrame: 20 }], keyframes: [], utterance_refs: [] },
    ];
    const operation = buildDirectorClipStoryboardOperation(director, "SOURCE_V2", {
        nodeId: "H3", segmentId: "canvas-clip", segment: {
            id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_V2" },
            storyboardShots: [{ id: "v2a", duration: 3, referenceBindingId: "kb" }, { id: "v2b", duration: 2 }],
            referenceBindings: [{ id: "kb", mediaType: "image", role: "storyboard", storageKey: "k.png", sourceNodeId: "FRAME_NODE" }],
        },
    });
    if (operation.type !== "replace_director_clip_storyboard") throw new Error("wrong operation");
    const [shotA, shotB] = operation.shots;
    const typedShotA = shotA as any, typedShotB = shotB as any;
    assert.equal(shotA.duration_frames, 72);
    assert.deepEqual(typedShotA.subject_usages[0].localStartFrame, 0);
    assert.deepEqual(typedShotA.subject_usages[0].localEndFrame, 72);
    // 关键帧同步缩放且必须小于新时长（48→36，96→71 贴边收敛）
    assert.deepEqual(typedShotA.keyframes.map((keyframe: any) => keyframe.localFrame), [36, 71]);
    // v2b 时长 24→48 帧同样翻倍：出现范围按比例缩放 (12,20)→(24,40)
    assert.deepEqual(typedShotB.subject_usages[0], { subjectId: "SUB:1", localStartFrame: 24, localEndFrame: 40 });
});

test("unbinding a storyboard slot removes its orphan image from the production reference snapshot", () => {
    const previousStoryboardShots = [
        { id: "s1", duration: 0.5, referenceBindingId: "orphaned-frame" },
        { id: "s2", duration: 0.5, referenceBindingId: "still-used" },
    ];
    const references = [
        { id: "orphaned-frame", mediaType: "image", role: "storyboard", storageKey: "deleted-frame.png" },
        { id: "still-used", mediaType: "image", role: "storyboard", storageKey: "retained-frame.png" },
    ];
    const director = formalDirector();
    const readState = { references: [{ assetId: "SHARED_character", sent: true }] };
    const sourceSegment = (director.source.segments as Array<Record<string, unknown>>)[0];
    sourceSegment.state = readState;
    sourceSegment.summary = "Author intent stays.";
    const operation = buildDirectorClipStoryboardOperation(director, "SOURCE_C4", {
        nodeId: "H3", segmentId: "canvas-clip", segment: {
            id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_C4" },
            storyboardShots: [{ id: "s1", duration: 0.5 }, { id: "s2", duration: 0.5, referenceBindingId: "still-used" }],
            referenceBindings: references,
        },
    }, { storyboardShots: previousStoryboardShots, referenceBindings: references });
    if (operation.type !== "replace_director_clip_storyboard") throw new Error("wrong operation");
    assert.deepEqual(operation.removedStoryboardBindingIds, ["orphaned-frame"]);
    assert.deepEqual(operation.keyframeBindings?.map(binding => binding.bindingId), ["still-used"]);
    assert.equal(Object.hasOwn(operation.segment!, "state"), false);
    assert.equal(operation.segment?.summary, "Author intent stays.");
    assert.deepEqual(sourceSegment.state, readState, "building the edit does not change the display snapshot");
});

test("a production Clip keeps its final Shot and accepts any image bound to its storyboard slot", () => {
    const base = { nodeId: "H3", segmentId: "canvas-clip", segment: { id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_C4" }, referenceBindings: [] } };
    assert.throws(() => buildDirectorClipStoryboardOperation(formalDirector(), "SOURCE_C4", { ...base, segment: { ...base.segment, storyboardShots: [] } }), /SHOT_LAST_IN_CLIP/);
    const operation = buildDirectorClipStoryboardOperation(formalDirector(), "SOURCE_C4", { ...base, segment: {
        ...base.segment, storyboardShots: [{ id: "s1", duration: 1, referenceBindingId: "unadopted" }],
        referenceBindings: [{ id: "unadopted", assetId: "IMAGE_ASSET", mediaType: "image", role: "storyboard", storageKey: "image:unknown", sourceNodeId: "IMAGE_NODE" }],
    } });
    assert.equal(operation.type, "replace_director_clip_storyboard");
    if (operation.type !== "replace_director_clip_storyboard") return;
    assert.equal((operation.shotInputs?.s1 as any)?.keyframePolicy, "reuse");
    assert.equal((operation.shotInputs?.s1 as any)?.keyframeAssetId, "storyboard:unadopted");
    assert.deepEqual(operation.keyframeBindings, [{ shotId: "s1", assetId: "storyboard:unadopted", bindingId: "unadopted", nodeId: "IMAGE_NODE", containerNodeId: "H3", storageKey: "image:unknown" }]);
});

test("canvas node and physical Clip identity resolve to the authoritative source Segment ID", () => {
    const source = { segments: [{ id: "SOURCE_C4", shot_ids: ["S1"] }] };
    const node = { id: "H3", metadata: { segments: [{ id: "canvas-clip", productionClipProjection: { targetId: "SOURCE_C4" } }] } };
    assert.equal(sourceSegmentForCanvasClip([node], source, "H3", "canvas-clip"), "SOURCE_C4");
    assert.throws(() => sourceSegmentForCanvasClip([{ ...node, id: "OTHER" }], source, "H3", "canvas-clip"), /TARGET_MISMATCH/);
});

test("H3 cannot post a stale ordinary Clip list after Studio replaces the reference", async t => {
    const originalFetch = globalThis.fetch;
    const originalLanguage = i18n.language;
    await i18n.changeLanguage("zh-CN");
    t.after(async () => { globalThis.fetch = originalFetch; await i18n.changeLanguage(originalLanguage); });
    const media = (storageKey: string, usage = "reference") => ({
        id: "ref", assetId: "asset", label: "Scene", role: "scene", storageKey, mediaType: "image", enabled: true, usage,
    });
    const stored = { ...node().metadata!.segments![0], referenceBindings: [media("image:old")], referenceOrder: ["ref"] };
    const baseline = clipReferenceEditFingerprint(stored);
    const input = { nodeId: "H3", segmentId: "canvas-clip", targetId: "SOURCE_C4", referenceBaseline: baseline,
        order: ["ref"], additions: [media("image:local")] };
    let active = structuredClone(stored);
    let revision = 1;
    const writes: any[] = [];
    let pending: Promise<void> | undefined;
    const confirmed: unknown[] = [];
    const service = createProductionEditing("canvas", node, async () => { await pending; }, project => confirmed.push(project.nodes));
    globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/canvas/projects/canvas")) {
            const latest = { ...node(), metadata: { segments: [active, { ...node().metadata!.segments![0], id: "other-clip", duration: revision }] } };
            return Response.json({ ok: true, project: { revision, nodes: [latest] } });
        }
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/production")) return Response.json({ ok: true, production: { revision, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) {
            const body = JSON.parse(String(init?.body));
            writes.push(body);
            assert.equal(body.ops[0].canvasEdit.expectedCanvasRevision, revision);
            // An order/enablement-only command intentionally has no additions list.
            const op = body.ops[0];
            active = { ...active, referenceBindings: (op.additions ?? active.referenceBindings)
                .map((r: ReturnType<typeof media>) => ({ ...r, enabled: !op.disabled.includes(r.id) })) };
            revision++;
            return Response.json({ ok: true, production: {} });
        }
        throw new Error("unexpected path " + path);
    };

    // The click waits for the preceding canvas writes. Studio replaces this
    // exact slot first, without changing the binding ID or authored order.
    let release!: () => void;
    pending = new Promise<void>(resolve => { release = resolve; });
    const outdated = service.setSegmentReferencePolicy!(input);
    active = { ...active, referenceBindings: [media("image:studio")] };
    revision++;
    release();
    await assert.rejects(outdated, /没有覆盖/);
    assert.equal(writes.length, 0);
    assert.equal(active.referenceBindings[0].storageKey, "image:studio");
    assert.deepEqual(confirmed, [[{ ...node(), metadata: { segments: [active, { ...node().metadata!.segments![0], id: "other-clip", duration: revision }] } }]]);

    // A user can retry from the confirmed snapshot even if a different
    // Clip changed in the meantime. Use the current project revision only
    // after the same Clip's authored inputs match the baseline.
    const refreshed = { ...input, referenceBaseline: clipReferenceEditFingerprint(active), additions: [media("image:h3")] };
    revision++;
    await service.setSegmentReferencePolicy!(refreshed);
    assert.equal(writes.length, 1);
    assert.equal(active.referenceBindings[0].storageKey, "image:h3");
    assert.equal(confirmed.length, 2, "read back the successful write without waiting for a broadcast");

    // A queued second action captured before the first commit must not
    // restore the old image. The same action using the new snapshot can.
    await assert.rejects(service.setSegmentReferencePolicy!({ ...refreshed, additions: [media("image:studio", "last_frame")] }), /没有覆盖/);
    assert.equal(writes.length, 1);
    const frame = { ...media("image:storyboard"), id: "frame", role: "storyboard", enabled: false };
    active.referenceBindings.push(frame);
    await service.setSegmentReferencePolicy!({ ...refreshed, referenceBaseline: clipReferenceEditFingerprint(active),
        order: ["ref", "frame"], additions: [{ ...media("image:h3", "last_frame"), enabled: false }] });
    assert.equal(writes.length, 2);
    assert.deepEqual(writes.at(-1).ops[0].disabled, ["frame", "ref"],
        "preserve the disabled storyboard while honoring the newly disabled ordinary reference");
    assert.equal(active.referenceBindings[0].usage, "last_frame");
    active.referenceBindings.push(frame);
    await service.setSegmentReferencePolicy!({ ...refreshed, referenceBaseline: clipReferenceEditFingerprint(active),
        order: ["ref", "frame"], additions: [media("image:h3", "last_frame")] });
    assert.deepEqual(writes.at(-1).ops[0].disabled, ["frame"], "the newly enabled ordinary reference leaves the deny list");

    const ref = active.referenceBindings[0];
    assert.equal(clipReferenceEditFingerprint({ ...active, steps: 42, referenceBindings: [{ ...ref, ordinal: 4, url: "/media/image%3Ah3" }] }),
        clipReferenceEditFingerprint(active), "generation settings and derived display fields do not change the editing baseline");
});

test("H3 refreshes a conflicted look on the exact Clip, without replaying a rejected choice", async t => {
    const orig = globalThis.fetch;
    t.after(() => { globalThis.fetch = orig; });
    const stale = { shots: { s1: "before", s2: "other" } };
    const fresh = { shots: { s1: "someone-else", s2: "other" } };
    const active = node(), updated = node();
    Object.assign(updated.metadata!.segments![0].productionClipProjection!, { lookBaselines: { P: fresh.shots } });
    const confirmed: unknown[] = [];
    const service = createProductionEditing("canvas", () => active, async () => {}, project => confirmed.push(project.nodes));
    const writes: any[] = [], prepares: any[] = [];
    let shouldProject = true, ownerRevision = 4;
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ project: { revision: 8, nodes: [updated] } });
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/production")) return Response.json({ ok: true, production: { revision: ownerRevision, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) {
            const request = JSON.parse(String(init?.body));
            writes.push(request);
            ownerRevision++;
            return JSON.stringify(request.ops[0].lookBaseline) === JSON.stringify(stale)
                ? Response.json({ ok: false, code: "SEGMENT_LOOK_CONFLICT", error: "SEGMENT_LOOK_CONFLICT: s1" }, { status: 409 })
                : Response.json({ ok: true, production: {} });
        }
        if (path.endsWith("/prepare-targets")) {
            prepares.push(JSON.parse(String(init?.body)));
            return Response.json({ ok: true, referenceSync: [{ targetId: "SOURCE_C4", projected: shouldProject, diagnostics: [] }], mediaSubmitted: false });
        }
        throw new Error("unexpected " + path);
    };
    const choose = { nodeId: "H3", segmentId: "canvas-clip", targetId: "SOURCE_C4", subjectId: "P", storageKey: "look:c", fromStorageKey: "look:a" };
    await assert.rejects(service.setSegmentSubjectLook!({ ...choose, lookBaseline: undefined as never }), /基线不可用/);
    assert.equal(writes.length, 0);
    assert.deepEqual(await service.setSegmentSubjectLook!({ ...choose, lookBaseline: stale }), { sourceSaved: false });
    assert.equal(writes.length, 1, "refresh does not retry the rejected write");
    assert.equal(writes[0].expectedRevision, 4);
    assert.deepEqual(writes[0].ops[0].lookBaseline, stale);
    assert.equal(prepares[0].expectedRevision, 5);
    assert.deepEqual(prepares[0].targets, ["segment:SOURCE_C4"]);
    assert.deepEqual(confirmed, [[updated]], "reopening sees the refreshed look even without WebSocket");
    assert.deepEqual(await service.setSegmentSubjectLook!({ ...choose, lookBaseline: fresh }), { sourceSaved: true, projectionSynced: true });
    shouldProject = false;
    assert.deepEqual(await service.setSegmentSubjectLook!({ ...choose, lookBaseline: fresh }), { sourceSaved: true, projectionSynced: false });
    assert.equal(confirmed.length, 2, "no fake projection after the source writes but synchronization fails");
});

test("reference edits do not ask to repair Picture citations or post a prompt edit", async t => {
    const originalFetch = globalThis.fetch, originalConfirm = Modal.confirm;
    t.after(() => { globalThis.fetch = originalFetch; Modal.confirm = originalConfirm; });
    const current = node(), clip = current.metadata!.segments![0];
    clip.prompt = "Use <Picture 4> in the opening.";
    const service = createProductionEditing("canvas", () => current, async () => {});
    const writes: any[] = [];
    let legacyBackend = false;
    Modal.confirm = () => { throw new Error("reference edits must never open a prompt repair modal"); };
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ project: { revision: 3, nodes: [current] } });
        if (path.endsWith("/production-context")) return Response.json({ context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/production")) return Response.json({ production: { revision: 7, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) {
            writes.push(JSON.parse(String(init?.body)));
            return legacyBackend ? Response.json({ error: "Picture 4 conflict", code: "CLIP_PICTURE_CONFLICT" }, { status: 400 })
                : Response.json({ ok: true, production: {} });
        }
        throw new Error("unexpected path " + path);
    };
    const request = { nodeId: "H3", segmentId: "canvas-clip", targetId: "SOURCE_C4",
        referenceBaseline: clipReferenceEditFingerprint(clip), order: [], additions: [] };
    assert.deepEqual(await service.setSegmentReferencePolicy!(request), { sourceSaved: true });
    legacyBackend = true;
    await assert.rejects(service.setSegmentReferencePolicy!(request), (e: unknown) => e instanceof BackendApiError && e.details.code === "CLIP_PICTURE_CONFLICT");
    assert.equal(writes.length, 2, "one reference write per edit even on a legacy server rejection");
    for (const request of writes) {
        assert.equal(request.expectedRevision, 7);
        assert.deepEqual(request.ops.map((op: { type: string }) => op.type), ["set_segment_reference_policy"]);
        assert.equal(request.ops[0].canvasEdit.expectedCanvasRevision, 3);
        assert.equal(Object.hasOwn(request.ops[0], "prompt"), false);
        assert.equal(request.ops[0].referenceBaseline, clipReferencePolicyBaseline(clip, (formalDirector().source.segments as Record<string, unknown>[])[0]));
    }
});


test("H3 recovers one rejected image save over unrelated canvas/owner edits, never overwrites a changed slot or moved target", async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    const image = (id: string, storageKey: string) => ({ id, assetId: id, role: "storyboard", mediaType: "image", storageKey, enabled: true });
    const beforeSlots = [{ id: "s1", duration: .5, referenceBindingId: "one" }, { id: "s2", duration: .5, referenceBindingId: "two" }];
    const beforeRefs = [image("one", "image:old-one"), image("two", "image:old-two")];
    const ownerNode = node();
    const base = { ...ownerNode.metadata!.segments![0], storyboardShots: beforeSlots, referenceBindings: beforeRefs, prompt: "saved prompt" };
    const desired = { ...base, referenceBindings: [beforeRefs[0], image("two", "image:chosen")] };
    const request = { nodeId: "H3", segmentId: "canvas-clip", baselineSegment: base, segment: desired, readBackSegment: false };
    let phase: "independent" | "refresh" | "same" | "deleted" | "moved" | "owner" | "fulfilled" | "twice" | "unknown" | "source";
    let writes: any[] = [];
    let fresh = false;
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        const director = formalDirector();
        const refs = fresh ? [image("one", "image:other-shot"), image(phase === "refresh" ? "two-new-cache-id" : "two", phase === "same" ? "image:someone-else" : phase === "fulfilled" ? "image:chosen" : "image:old-two")] : beforeRefs;
        if (fresh) {
            (director.source.shots as any[])[1].title = "new independent text";
            if (phase === "source") (director.source.shots as any[])[1].scene_id = "MOVED";
            if (phase === "deleted") {
                (director.source.segments as any[])[0].shot_ids = ["s1"];
                (director.source.shots as any[]).pop();
            }
        }
        const slots = fresh && phase === "deleted" ? [beforeSlots[0]] : fresh && phase === "refresh" ? [beforeSlots[0], { ...beforeSlots[1], referenceBindingId: "two-new-cache-id" }] : beforeSlots;
        const live = { ...ownerNode, id: fresh && phase === "moved" ? "H3-NEW" : "H3", metadata: { segments: [{ ...base, storyboardShots: slots, referenceBindings: refs }] } };
        if (path.endsWith("/production-context")) return Response.json({ context: { canvasId: "canvas", owner: { kind: "episode", id: fresh && phase === "owner" ? "other" : "ep" } } });
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ project: { revision: fresh ? 4 : 3, nodes: [live] } });
        if (path.endsWith("/production")) return Response.json({ production: { revision: fresh ? 11 : 10, draft: { director } } });
        if (path.endsWith("/storyboard-track")) return Response.json({ tracks: { "canvas-clip": { storyboardShots: slots, referenceBindings: refs, duration: 1 } } });
        if (path.endsWith("/ops")) {
            writes.push(JSON.parse(String(init?.body)));
            if (!fresh || phase === "twice") {
                fresh = true;
                return Response.json({ code: phase === "unknown" ? "IDEMPOTENCY_CONFLICT" : "CLIP_CANVAS_REVISION_CHANGED", error: "fixture conflict" }, { status: 409 });
            }
            return Response.json({ production: {} });
        }
        throw new Error("unexpected " + path);
    };
    const service = createProductionEditing("canvas", () => ownerNode, async () => {});
    for (phase of ["independent", "refresh", "same", "deleted", "moved", "owner", "fulfilled", "twice", "unknown", "source"] as const) {
        writes = []; fresh = false;
        if (phase === "independent" || phase === "refresh" || phase === "fulfilled") {
            assert.equal((await service.replaceStoryboardTrack(request)).sourceSaved, true, phase);
            assert.equal(writes.length, phase === "fulfilled" ? 1 : 2, phase);
            if (phase !== "fulfilled") {
                assert.notEqual(writes[0].operationId, writes[1].operationId);
                assert.equal(writes[1].expectedRevision, 11);
                const [op] = writes[1].ops;
                assert.equal(op.canvasEdit.expectedCanvasRevision, 4);
                assert.deepEqual(op.shots.map((shot: any) => shot.id), ["s2"]);
                assert.equal(op.shots[0].title, "new independent text");
                assert.equal(op.keyframeBindings[0].storageKey, "image:chosen");
                assert.equal(Object.hasOwn(op, "prompt"), false);
            }
        } else {
            await assert.rejects(service.replaceStoryboardTrack(request), phase);
            assert.equal(writes.length, phase === "twice" ? 2 : 1, phase);
        }
    }
});

test("canvas clip deletion posts confirmed delete_director_clip to remove the Clip and its Shots", async t => {
    const originalFetch = globalThis.fetch, originalConfirm = Modal.confirm;
    t.after(() => { globalThis.fetch = originalFetch; Modal.confirm = originalConfirm; });
    const current = node(), writes: any[] = [];
    Modal.confirm = (config: any) => { config.onOk?.({}); return {} as any; };
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/canvas/projects/canvas")) return Response.json({ ok: true, project: { revision: 3, nodes: [current] } });
        if (path.endsWith("/production-context")) return Response.json({ ok: true, context: { canvasId: "canvas", owner: { kind: "episode", id: "ep" } } });
        if (path.endsWith("/drama/episodes/ep/production")) return Response.json({ ok: true, production: { revision: 7, draft: { director: formalDirector() } } });
        if (path.endsWith("/ops")) { writes.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, production: {} }); }
        throw new Error("unexpected path " + path);
    };
    const service = createProductionEditing("canvas", () => current, async () => {});
    assert.deepEqual(await service.deleteClip!({ nodeId: "H3", segmentId: "canvas-clip" }), { sourceSaved: true, targetId: "SOURCE_C4" });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].ops, [{ type: "delete_director_clip", segmentId: "SOURCE_C4", expectedCanvasRevision: 3, confirmed: true }]);
});
