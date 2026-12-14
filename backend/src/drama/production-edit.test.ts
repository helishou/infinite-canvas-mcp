import assert from "node:assert/strict";
import { test } from "node:test";
import { BackendDatabase } from "../db.js";
import { planPromptInvalidation } from "./production-edit/prompt-invalidation.js";
import { SourceHistory } from "./production-edit/source-history.js";

test("late edits preserve deletion generations, baselines and owner isolation", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const episodes = new SourceHistory(db.db, { kind: "episode", id: "same" });
    const canvas = new SourceHistory(db.db, { kind: "canvas", id: "same" });
    const original = { shots: [{ id: "s1", title: "Original" }] };
    const replacement = { shots: [{ id: "s1", title: "Replacement" }] };
    episodes.ensureBaseline(1, original);
    canvas.ensureBaseline(1, original);
    episodes.recordChanges(original, {}, 2, "remove");
    episodes.recordChanges({}, replacement, 3, "replace");
    const op = { type: "edit_director_shot", action: "delete", shotId: "s1" } as const;
    const stale = { baseRevision: 1, currentRevision: 3 };
    assert.equal(episodes.skipStaleDelete(op, stale), true);
    assert.equal(canvas.skipStaleDelete(op, stale), false);
    assert.equal(episodes.skipStaleDelete(op, { baseRevision: 3, currentRevision: 4 }), false);
    assert.throws(() => episodes.skipStaleDelete(op, { ...stale, baseRevision: 0 }), { code: "BASE_HISTORY_UNAVAILABLE" });
    episodes.recordChanges(replacement, {}, 4, "remove-replacement");
    const target = { source: {} };
    episodes.restoreMissing(target, { type: "shot", id: "s1" }, { baseRevision: 3, currentRevision: 4 });
    assert.deepEqual(target.source, replacement);
    assert.throws(() => episodes.restoreMissing({ source: {} }, { type: "shot", id: "s1" }, { baseRevision: 2, currentRevision: 4 }),
        { code: "BASE_HISTORY_UNAVAILABLE" });
});

test("direct shot and subject changes stop the serial tail at the last directly affected segment", () => {
    const before = {
        shots: [{ id: "one", visual: "before" }, { id: "three", subject_usages: [{ subjectId: "lead" }] }],
        subject_registry: [{ id: "lead", look: "old" }],
        segments: ["one", "two", "three", "four"].map(id => ({ id, shot_ids: [id] })),
    };
    const after = structuredClone(before);
    after.shots[0].visual = "after";
    after.subject_registry[0].look = "new";
    assert.deepEqual(planPromptInvalidation(before, after), {
        segmentIds: ["one", "two", "three", "four"], direct: ["one", "three"], lastChanged: 2,
    });
    assert.deepEqual(planPromptInvalidation(after, structuredClone(after)).direct, []);
    after.segments[3].shot_ids = ["two"];
    assert.deepEqual(planPromptInvalidation(before, after).direct, ["one", "three", "four"]);
});
