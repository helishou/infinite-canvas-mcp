import assert from "node:assert/strict";
import test from "node:test";
import { structureEditTargetIds } from "./production-structure-targets.js";

/**
 * 合并/重分组后，目标段的画布投影（尤其 duration）不能被 readyness 过滤掉。
 * 结构编辑的目标必须进入 forceBoundaryTargets，让 clipOperations 放行其 update_h3_segment。
 */
test("set_director_segment_group 的目标段进入强制投影集合", () => {
    const ops = [
        { type: "set_director_segment_group", segmentId: "seg-target", shotIds: ["s1", "s2"], removeSegmentIds: ["seg-short"] },
    ];
    assert.deepEqual([...structureEditTargetIds(ops as any)], ["seg-target"]);
});

test("repartition_director_clips 涉及的段进入强制投影集合", () => {
    const ops = [
        { type: "repartition_director_clips", shotIds: ["s1", "s2", "s3"],
          segments: [{ id: "seg-a", shot_ids: ["s1", "s2"] }, { id: "seg-b", shot_ids: ["s3"] }] },
    ];
    const ids = structureEditTargetIds(ops as any);
    assert.ok(ids.has("seg-a") && ids.has("seg-b"));
});

test("非结构编辑的 op 不进入强制投影集合", () => {
    const ops = [
        { type: "set_director_brief", brief: "x" },
        { type: "request_director_clip_refresh", segmentId: "seg-r" },
    ];
    assert.equal(structureEditTargetIds(ops as any).size, 0);
});

test("delete_director_clip 的目标段也需强制投影（删段同步）", () => {
    const ops = [{ type: "delete_director_clip", segmentId: "seg-dead", expectedCanvasRevision: 1, confirmed: true }];
    assert.ok(structureEditTargetIds(ops as any).has("seg-dead"));
});
