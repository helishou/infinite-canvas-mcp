import assert from "node:assert/strict";
import test from "node:test";
import { shouldFetchSegmentVersionHistory } from "./studio-version-clip-videos";

test("segment history is deferred until opened and does not refetch the same owner", () => {
    assert.equal(shouldFetchSegmentVersionHistory(false, "segment-1", "owner-1"), false);
    assert.equal(shouldFetchSegmentVersionHistory(true, undefined, "owner-1"), false);
    assert.equal(shouldFetchSegmentVersionHistory(true, "segment-1", "owner-1"), true);
    assert.equal(shouldFetchSegmentVersionHistory(true, "segment-1", "owner-1", "owner-1"), false);
    assert.equal(shouldFetchSegmentVersionHistory(true, "segment-1", "owner-2", "owner-1"), true);
});
