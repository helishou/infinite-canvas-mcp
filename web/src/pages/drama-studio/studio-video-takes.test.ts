import assert from "node:assert/strict";
import test from "node:test";
import { markCurrentVideoTake, type StudioSegmentVersion } from "./use-studio-data";

const key = "video:same";
const url = (key: string) => `/media/${key}`;
const versions = ["one", "two", "three"].map((id, index) => ({
    id, version: index + 1, storageKey: key, status: "success", source: "pipeline", current: false,
} as StudioSegmentVersion));

test("only the selected video receipt is current, regardless of history or log order", () => {
    const results = versions.map(row => ({ storageKey: key, generationLogId: row.id, source: "restore" }));
    for (const active of versions) for (const rows of [versions, versions.toReversed()]) for (const history of [results, results.toReversed()]) {
        const marked = markCurrentVideoTake({ resultStorageKey: key, generationLogId: active.id, results: history }, rows, url);
        assert.deepEqual(marked.filter(row => row.current).map(row => row.id), [active.id]);
        assert.deepEqual(marked.filter(row => row.source === "restore").map(row => row.id), [active.id]);
        assert.equal(marked.length, 3);
    }
    assert.ok(versions.every(row => !row.current && row.source === "pipeline"));
});

test("a missing selected log remains a separate canvas entry, not a same-byte substitute", () => {
    for (const id of ["pruned", ""]) {
        const marked = markCurrentVideoTake({ resultStorageKey: key, results: [{ storageKey: key, generationLogId: id }] }, versions, url);
        assert.equal(marked.length, 4);
        assert.deepEqual(marked.filter(row => row.current).map(row => [row.canvasKept, row.retainedLogId]), [[true, id]]);
    }
});

test("only one successful receipt can recover a legacy current file", () => {
    const legacy = { resultStorageKey: key, results: [{ storageKey: key }] };
    const failed = { ...versions[1], status: "failed", version: null };
    const marked = markCurrentVideoTake(legacy, [versions[0], failed], url);
    assert.deepEqual(marked.filter(row => row.current).map(row => row.id), ["one"]);
    assert.equal(marked.length, 2);
    assert.deepEqual(markCurrentVideoTake({ resultStorageKey: key }, [versions[0]], url).map(row => [row.id, row.current]), [["one", true]]);
    for (const results of [
        [{ storageKey: key }, { storageKey: key, generationLogId: "pruned" }],
        [{ storageKey: key }, { storageKey: key }],
    ]) {
        const ambiguous = markCurrentVideoTake({ ...legacy, results }, [versions[0]], url);
        assert.deepEqual(ambiguous.filter(row => row.current).map(row => row.id), [`canvas:${key}`]);
    }
});
