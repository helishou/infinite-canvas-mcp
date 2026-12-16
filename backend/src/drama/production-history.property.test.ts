import assert from "node:assert/strict";
import test from "node:test";
import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { SourceHistory } from "./production-edit/source-history.js";

// Independent oracle: a generation is a continuous interval of presence, not a DB generation counter.
// At every revision the title changes, so restoring the first instead of the last live snapshot fails.
const entityTypes = [
    ["shot", "shots", { type: "edit_director_shot", action: "delete", shotId: "x" }],
    ["asset", "asset_plan", { type: "delete_director_asset", id: "x", confirmed: true }],
    ["segment", "segments", { type: "delete_director_clip", segmentId: "x", expectedCanvasRevision: 1, confirmed: true }],
    ["scene", "script_scenes", { type: "archive_director_scene", sceneId: "x", expectedCanvasRevision: 1, confirmed: true }],
] as const satisfies ReadonlyArray<readonly [string, string, ProductionOperation]>;

test("property: every five-revision presence history protects a new generation and restores only a witnessed deletion", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const length = 5;
    let deletes = 0, restores = 0, livePatches = 0;
    for (let mask = 0; mask < 2 ** length; mask++) {
        // Colliding owner IDs, different owner kinds, opposite histories. Entity IDs collide too.
        for (const kind of ["episode", "canvas"] as const) {
            const owner = { kind, id: "owner" + mask };
            const history = new SourceHistory(db.db, owner);
            const traces = entityTypes.map((_, i) => Array.from({ length }, (_, r) =>
                Boolean(((mask ^ i) >> r) & 1) === (kind === "episode")));
            const item = (type: string, r: number) => ({ id: "x", title: [kind, type, r].join(":") });
            const snapshots = Array.from({ length }, (_, r) => Object.fromEntries(
                entityTypes.map(([type, collection], i) => [collection, traces[i][r] ? [item(type, r)] : []])));
            history.ensureBaseline(0, snapshots[0]);
            for (let r = 1; r < length; r++) history.recordChanges(snapshots[r - 1], snapshots[r], r, "op" + r);
            // Re-opening an existing history must not redefine its baseline.
            history.ensureBaseline(length - 1, snapshots.at(-1));
            for (const [index, [type, collection, deletion]] of entityTypes.entries()) {
                const live = traces[index];
                for (let base = 0; base < length - 1; base++) {
                    const revisions = { baseRevision: base, currentRevision: length - 1 };
                    const witness = JSON.stringify({ kind, type, live, base });
                    const skip = () => history.skipStaleDelete(deletion, revisions);
                    const known = live.slice(0, base + 1).some(Boolean);
                    if (!known) assert.throws(skip, { code: "BASE_HISTORY_UNAVAILABLE" }, witness);
                    else assert.equal(skip(), !live.slice(base).every(Boolean), witness);
                    deletes++;
                    if (live.at(-1)) {
                        const target = { source: structuredClone(snapshots.at(-1)!) };
                        const prepare = () => history.restoreMissing(target, { type, id: "x" }, revisions);
                        if (live.slice(base).every(Boolean)) prepare();
                        else assert.throws(prepare, { code: "BASE_HISTORY_UNAVAILABLE" }, witness);
                        assert.deepEqual(target.source, snapshots.at(-1), witness);
                        livePatches++;
                        continue;
                    }
                    const target = { source: { [collection]: [] } };
                    const restore = () => history.restoreMissing(target, { type, id: "x" }, revisions);
                    const last = live.lastIndexOf(true);
                    if (base <= last && live.slice(base, last + 1).every(Boolean)) {
                        restore();
                        restore(); // Idempotent if another operation in this batch already restored it.
                        assert.deepEqual(target.source[collection], [item(type, last)], witness);
                    } else {
                        assert.throws(restore, { code: "BASE_HISTORY_UNAVAILABLE" }, witness);
                        assert.deepEqual(target.source[collection], [], witness);
                    }
                    restores++;
                }
            }
        }
    }
    assert.deepEqual({ deletes, restores, livePatches }, { deletes: 1024, restores: 512, livePatches: 512 });
});

test("property: deleting the base evidence never grants recovery from a later tombstone", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    for (const [type, collection] of entityTypes) {
        const history = new SourceHistory(db.db, { kind: "episode", id: type });
        const initial = { [collection]: [{ id: "x" }] };
        history.ensureBaseline(1, initial);
        history.recordChanges(initial, {}, 2, "delete");
        db.db.prepare("DELETE FROM production_source_lifecycle_events WHERE owner_id=? AND revision=1").run(type);
        assert.throws(() => history.restoreMissing({ source: {} }, { type, id: "x" },
            { baseRevision: 1, currentRevision: 2 }), { code: "BASE_HISTORY_UNAVAILABLE" }, type);
    }
});
