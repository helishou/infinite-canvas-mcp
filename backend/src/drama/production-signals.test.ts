import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";

test("production signals count only current authored Clips and active archived video", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const now = "2026-12-18T00:00:00.000Z";
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: now, isDrama: true });
    const source = { shots: [{ id: "shot-1" }], segments: [{ id: "clip-1" }, { id: "clip-2" }, { id: "clip-3" }] };
    db.createCanvasProject({ id: "canvas", title: "Canvas", revision: 1, connections: [], nodes: [
        { id: "h3", type: "minimax-h3:video", metadata: { segments: [
            { id: "mapped", productionClipProjection: { targetId: "clip-1" }, prompt: "Actual text", resultStorageKey: "video:first" },
            { id: "clip-2", prompt: "Older text", resultStorageKey: "video:stale", inputOutdated: true },
            { id: "clip-3", prompt: " \n\t ", results: [{ storageKey: "video:older" }] },
            { id: "deleted", prompt: "Removed", resultStorageKey: "video:stale" },
        ] } },
    ] } as never);
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: "canvas" });
    db.db.prepare("INSERT INTO episode_productions (episode_id, draft_json, updated_at) VALUES (?, ?, ?)")
        .run("ep", JSON.stringify({ director: { source, assets: { "actor": { storageKey: "image:actor" } } },
            settings: { storyboardImageMode: "skip" } }), now);
    for (const storageKey of ["video:first", "video:stale", "image:actor"]) {
        db.upsertMediaFile({ storageKey, filePath: "archive/" + storageKey,
            mimeType: storageKey.startsWith("video:") ? "video/mp4" : "image/png",
            bytes: 1, width: 1, height: 1, durationMs: null, createdAt: now });
    }
    assert.deepEqual(db.listEpisodeProductionSignals(["ep"]).ep, {
        shots: 1, segments: 3, videoClips: 0, archivedVideoClips: 2, reviewVideoClips: 0, promptClips: 1, keyframesSkipped: true,
        keyframes: 0, assets: 1, hasFinal: false,
    });
    const verified = db.listEpisodeProductionSignals(["ep"], canvasId => {
        assert.equal(canvasId, "canvas");
        return [
            { nodeId: "h3", segmentId: "mapped", state: "unverified" },
            { nodeId: "h3", segmentId: "clip-2", state: "outdated" },
            { nodeId: "h3", segmentId: "deleted", state: "current" },
        ];
    }).ep!;
    assert.equal(verified.videoClips, 0);
    assert.equal(verified.archivedVideoClips, 2);
    assert.equal(verified.reviewVideoClips, 1);

    const duplicate = (id: string, meta: Record<string, unknown>) => ({ type: "add_node", id, nodeType: "minimax-h3", position: { x: 0, y: 0 },
        metadata: { ...meta, segments: [{ id, prompt: "duplicate", resultStorageKey: "video:first", productionClipProjection: { targetId: "clip-1" } }] } });
    db.applyCanvasProjectOperations("canvas", undefined, [duplicate("foreign", { productionOwnerId: "another" })] as never);
    const proofs = () => ["h3", "foreign", "contested"].map(id => ({ nodeId: id, segmentId: id === "h3" ? "mapped" : id, state: "current" as const }));
    assert.equal(db.listEpisodeProductionSignals(["ep"], proofs).ep!.videoClips, 1);
    db.applyCanvasProjectOperations("canvas", undefined, [duplicate("contested", {})] as never);
    assert.equal(db.listEpisodeProductionSignals(["ep"], proofs).ep!.videoClips, 0, "two claims are ambiguous in Studio and must also be ambiguous in the episode signal");
});
