import assert from "node:assert/strict";
import test from "node:test";
import { deriveLegacyClipHistory } from "./studio-legacy-history";
import { requireStudioLiveClip, studioClipHistoryRows, studioLiveClipIndex, uniqueClipMediaByTarget } from "./studio-live-clips";
import { selectStudioClipMedia } from "./use-studio-data";

const group = { id: "s", nodeId: "archived", segmentId: "clip" };
const formal = { director: { source: { segments: [{ id: "s" }] } }, clipGroups: [group] };
const makeNode = (id: string, targetId: string | undefined, metadata = {}, clipId = "clip") => ({
    id, type: "smart-minimax-h3:video", metadata: {
        ...metadata,
        segments: [{ id: clipId, ...(targetId && { productionClipProjection: { targetId } }), prompt: id, status: "failed",
            errorDetails: `error-${id}`, resultStorageKey: `video:${id}`, results: [{ storageKey: `video:${id}` }] }],
    },
});
const old = makeNode("archived", "s", { productionArchiveLabel: "改编前原视频", productionOwnerId: "ep", productionOwnerKind: "episode" });
const foreign = makeNode("foreign", "s", { productionOwnerId: "ep-b", productionOwnerKind: "episode" });
const canvasOwned = makeNode("canvas-owned", "s", { productionOwnerId: "ep", productionOwnerKind: "canvas" });
const live = makeNode("live", "s"); // Legacy production owner fields need not exist.
const unrelated = makeNode("unrelated", "removed");

test("card, error and editor follow the sole owned live binding, even with stale clipGroups", () => {
    const candidates = [old, foreign, canvasOwned, unrelated, live];
    for (let i = 0; i < candidates.length; i += 1) {
        const nodes = [...candidates.slice(i), ...candidates.slice(0, i)];
        const projection = selectStudioClipMedia({ nodes }, "ep", formal);
        assert.deepEqual(projection.clips.map(c => [c.nodeId, c.prompt, c.storageKey]), [["live", "live", "video:live"]]);
        assert.deepEqual(projection.errorsByTarget, { s: "error-live" });
        assert.equal(requireStudioLiveClip(studioLiveClipIndex(nodes, "ep", formal), "s").nodeId, "live");
    }
});

test("multiple live claims are explicit and never display either Clip or its error", () => {
    for (const nodes of [[old, live, makeNode("duplicate", "s"), foreign], [live, makeNode("duplicate", "s"), old].reverse()]) {
        const projection = selectStudioClipMedia({ nodes }, "ep", formal);
        assert.deepEqual(projection.clips, []);
        assert.deepEqual(projection.errorsByTarget, {});
        assert.deepEqual([...projection.ambiguous], ["s"]);
        assert.throws(() => requireStudioLiveClip(studioLiveClipIndex(nodes, "ep", formal), "s"), /多个画布 Clip/);
    }
    assert.equal(uniqueClipMediaByTarget([{ targetId: "s" }, { targetId: "s" }]).size, 0);
});

test("only legacy summaries may use an unprojected physical ID; explicit empty source means no live Clip", () => {
    const nodes = [makeNode("legacy", undefined, {}, "s")];
    assert.equal(requireStudioLiveClip(studioLiveClipIndex(nodes, "ep", { clipGroups: [group] }), "s").nodeId, "legacy");
    assert.equal(studioLiveClipIndex(nodes, "ep", formal).byTarget.size, 0);
    assert.equal(studioLiveClipIndex([live], "ep", { ...formal, director: { source: { segments: [] } } }).byTarget.size, 0);
});

test("archive remains visible in history when target is reused, without stealing live or foreign logs", () => {
    const rows = studioClipHistoryRows([old, live, foreign, canvasOwned], "ep");
    const before = JSON.stringify(rows);
    const history = deriveLegacyClipHistory(rows, new Set(["s"]), [
        { id: "old-log", nodeId: "archived", segmentId: "clip", status: "succeeded", outputs: [{ storageKey: "video:archived" }] },
        { id: "live-log", nodeId: "live", segmentId: "clip", status: "succeeded", outputs: [{ storageKey: "video:live" }] },
        { id: "unknown-log", segmentId: "clip", status: "succeeded", outputs: [{ storageKey: "video:unknown" }] },
    ]);
    assert.deepEqual(history.map(row => [row.nodeId, row.versions.map(version => version.id)]), [["archived", ["old-log"]]]);
    assert.equal(JSON.stringify(rows), before);
});

test("two rows sharing a physical address cannot be navigated even when their formal IDs differ", () => {
    const nodes = [makeNode("live", "s")];
    nodes[0].metadata.segments.push(...makeNode("live", "different").metadata.segments);
    assert.throws(() => requireStudioLiveClip(studioLiveClipIndex(nodes, "ep", formal), "s"), /多个画布 Clip/);
});

test("selected-output proof is scoped to the same revision, carrier and media; history cannot promote itself", () => {
    const canvas = { nodes: [live], revision: 8 };
    const selected = { canvasRevision: 8, nodeId: "live", segmentId: "clip", storageKey: "video:live", state: "current", dimensions: { width: 1600, height: 896 } };
    const withProof = (proof: object) => ({ director: { source: { segments: [{ id: "s", state: { selectedVideo: proof } }] } } });
    const read = (proof: object) => selectStudioClipMedia(canvas, "ep", withProof(proof)).clips[0];
    assert.equal(read(selected).outputState, "current");
    assert.deepEqual(read(selected).videoDimensions, { width: 1600, height: 896 });
    for (const change of [{ canvasRevision: 7 }, { nodeId: "copy" }, { segmentId: "other" }, { storageKey: "video:older" }]) {
        const row = read({ ...selected, ...change });
        assert.equal(row.outputState, "unverified");
        assert.equal(row.videoDimensions, undefined);
    }
    const historical = structuredClone(canvas);
    historical.nodes[0].metadata.segments[0].resultStorageKey = "";
    const row = selectStudioClipMedia(historical, "ep", withProof(selected)).clips[0];
    assert.equal(row.storageKey, "");
    assert.equal(row.outputState, "history_only");
});
