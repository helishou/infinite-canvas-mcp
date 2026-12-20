import assert from "node:assert/strict";
import test from "node:test";
import { buildDirectorSourceCandidate } from "./director-source-candidate.js";

function legacy() {
    return {
        version: 1, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        scene_registry: [{ id: "room", name: "Room" }],
        script_scenes: [{ id: "scene", scene_id: "room", text: "Arrival", beat_ids: ["beat"] }],
        asset_plan: [], subject_registry: [],
        shots: [
            { id: "a", timeline_id: "main", scene_id: "room", story_order: 0, story_beat_ids: ["beat"], start_frame: 12, end_frame: 36 },
            { id: "b", timeline_id: "main", scene_id: "room", story_order: 1, story_beat_ids: ["beat"], start_frame: 36, end_frame: 84 },
        ],
        segments: [{ id: "clip", timeline_id: "main", shot_ids: ["a", "b"], mode: "Ref2VA" }],
        ledger: { contract_version: 2, timelines: [{ id: "main", start_frame: 12 }], facts: [], initial: [], events: [], requirements: [], coverage: [] },
    };
}

test("只读转换保持两个镜头的帧窗、Clip ID、镜头归属和原稿", () => {
    const input = legacy(), before = structuredClone(input);
    const output = buildDirectorSourceCandidate(input);
    assert.deepEqual(input, before);
    assert.deepEqual(output.blockers, []);
    assert.equal(output.source?.version, 2);
    assert.deepEqual(output.source?.segments, input.segments);
    assert.deepEqual((output.source?.shots as Array<Record<string, unknown>>).map(shot => [shot.id, shot.start_frame, shot.end_frame, shot.duration_frames]),
        [["a", undefined, undefined, 24], ["b", undefined, undefined, 48]]);
});

test("旧稿有空档、重叠或未映射的对白和素材，不输出看似成功的候选稿", () => {
    for (const start of [35, 37]) {
        const input = legacy();
        input.shots[1]!.start_frame = start;
        const migrated = buildDirectorSourceCandidate(input);
        assert.equal(migrated.source, null);
        assert.match(migrated.blockers.join(";"), /改变剪辑帧窗/);
    }
    const input = legacy();
    Object.assign(input.shots[0]!, { dialogues: [{ speaker: "visitor", text: "你好" }], required_assets: ["a"] });
    const migrated = buildDirectorSourceCandidate(input);
    assert.equal(migrated.source, null);
    assert.match(migrated.blockers.join(";"), /dialogues/);
    assert.match(migrated.blockers.join(";"), /required_assets/);
    input.ledger.contract_version = 1;
    assert.equal(buildDirectorSourceCandidate(input).source, null);
});
