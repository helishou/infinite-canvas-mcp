import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";

import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { startServer } from "../server.js";

const draft = {
    director: {
        assets: { "storyboard:KF-NEW": { storageKey: "image:fresh", nodeId: "image-new" } },
        shotInputs: {}, artifacts: [],
        source: {
            version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, fps_num: 24, fps_den: 1,
            shots: [{ id: "S1", duration_frames: 48, keyframes: [
                { id: "KF:S1", assetId: "storyboard:KF-NEW", anchor: "opening", requiredForSubmission: true, sourceNode: { nodeId: "image-new" } },
            ] }],
            segments: [{ id: "CLIP-1", shot_ids: ["S1"] }],
        },
    },
    settings: {},
};

async function harness(t: TestContext, duplicate = false) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    db.createCanvasProject({
        id: "canvas",
        nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: [{
            id: "clip-1", sourceShotId: "S1", duration: 1, storyboardModeEnabled: true,
            productionClipProjection: { targetId: "CLIP-1" },
            // 画布上停在旧图：制作台把关键帧换成了 image:fresh。
            storyboardShots: [{ id: "S1", duration: 2, referenceBindingId: "slot" }],
            referenceBindings: [{ id: "slot", role: "storyboard", mediaType: "image", storageKey: "image:old" }],
        }] } }, ...(duplicate ? [{ id: "other", type: "minimax-h3:video", metadata: { segments: [{
            id: "clip-1", duration: 9, productionClipProjection: { targetId: "CLIP-2" },
        }] } }] : [])],
        connections: [],
    } as never);
    db.db.prepare("INSERT INTO canvas_productions (project_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?,?,?,?,?,?)")
        .run("canvas", 7, JSON.stringify(duplicate ? { ...draft, director: { ...draft.director, source: { ...draft.director.source,
            shots: [...draft.director.source.shots, { id: "S2", duration_frames: 192 }],
            segments: [...draft.director.source.segments, { id: "CLIP-2", shot_ids: ["S2"] }],
        } } } : draft), null, 0, new Date().toISOString());
    const { app } = startServer(db, { url: "http://127.0.0.1", token: "fixture-token", port: 0, origins: [] }, { stores });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    return (route: string) => fetch(`http://127.0.0.1:${address.port}${route}`, { headers: { authorization: "Bearer fixture-token" } });
}

test("the storyboard track route serves the authored keyframe, not the stale canvas copy", async (t) => {
    const request = await harness(t);
    const response = await request(`/canvas/projects/canvas/storyboard-track?nodeId=h3`);
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; revision: number; tracks: Record<string, any> };
    const track = body.tracks["clip-1"];
    assert.ok(track, "the derived track must be reported for the compiler-owned Clip");
    assert.equal(track.storyboardShots[0].referenceBindingId, "slot");
    assert.equal(track.storyboardShots[0].duration, 2);
    const bindings = track.referenceBindings.filter((binding: any) => binding.role === "storyboard");
    assert.equal(bindings.length, 1, "the replaced slot must not keep the old storyboard image");
    assert.equal(bindings[0].storageKey, "image:fresh");
    assert.equal(typeof body.revision, "number");
});

test("clips without an authored keyframe are not reported, and unknown canvases 404", async (t) => {
    const request = await harness(t);
    const scoped = await request(`/canvas/projects/canvas/storyboard-track?nodeId=missing-node`);
    assert.deepEqual((await scoped.json() as { tracks: Record<string, unknown> }).tracks, {});
    const missing = await request(`/canvas/projects/nope/storyboard-track`);
    assert.equal(missing.status, 404);
});

test("node-scoped track reads preserve same-named Clips; an ambiguous unscoped read is rejected", async t => {
    const request = await harness(t, true);
    for (const [id, expected] of [["h3", 2], ["other", 8]] as const) {
        const body = await (await request("/canvas/projects/canvas/storyboard-track?nodeId=" + id)).json();
        assert.equal(body.tracks["clip-1"].duration, expected);
    }
    const ambiguous = await request("/canvas/projects/canvas/storyboard-track");
    assert.equal(ambiguous.status, 409);
    assert.equal((await ambiguous.json()).code, "AMBIGUOUS_SEGMENT_ID");
});
