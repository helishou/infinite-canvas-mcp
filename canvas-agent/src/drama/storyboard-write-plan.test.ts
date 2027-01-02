import test from "node:test";
import assert from "node:assert/strict";
import { planStoryboardWriteOps } from "./chapter-storyboard.js";

/**
 * 场景级写镜预演（MCP production_write_storyboard 的纯函数内核）。
 * 断言的是「一次调用产出整场一次性替换」，以及景别确实由 shotSize 决定而不是靠运镜词猜。
 */
const scene = {
    sceneKey: "road",
    sceneName: "荒野古道",
    environmentId: "entity-scene-1",
    beats: [
        {
            title: "错身",
            action: "两人在古道迎面错身，女子偏头，崇良脚步骤停。",
            shotSize: "中景",
            camera: "跟",
            imagePrompt: "起幅中景：古道中段两人错身，女子在前，崇良在后。",
            videoPrompt: "0-2 秒两人错身，2-4 秒女子偏头，4-5 秒崇良脚步骤停。",
            seconds: 5,
        },
        {
            title: "视线",
            action: "女子眼底浮起猛兽盯猎的锐利，崇良瞳孔一缩。",
            shotSize: "特写",
            camera: "固定",
            imagePrompt: "起幅特写：女子的眼睛占满画框。",
            videoPrompt: "0-3 秒视线落定，崇良瞳孔收缩。",
            seconds: 3,
            dialogue: "明明知道我是谁，还敢一个人跑来送死？",
            speaker: "蟒妻",
        },
    ],
};

test("场景级写镜：一次产出整场替换 op，镜头数与对白正确", () => {
    const { ops, preview, diagnostics } = planStoryboardWriteOps({ chapterId: "ch1", scene, sceneId: "script-scene-1" });

    assert.equal(ops.length, 1, "一个场景只应产出一条 replace 操作");
    assert.equal(ops[0].type, "replace_director_scene_storyboard");
    assert.equal(ops[0].sceneId, "script-scene-1", "场景 ID 走显式传入的剧本场次，不回落到环境 ID");
    assert.equal(ops[0].shots.length, 2);
    assert.equal(preview.shots, 2);
    assert.ok(preview.segments >= 1, "至少要装出一个 Clip");
    assert.ok(preview.totalSeconds > 0);
    assert.ok(Array.isArray(diagnostics));
});

test("景别按 shotSize 决定：中景与特写不会被运镜词统一成同一档", () => {
    const { preview } = planStoryboardWriteOps({ chapterId: "ch1", scene });
    assert.equal(preview.framings.length, 2);
    assert.notEqual(preview.framings[0], preview.framings[1], "两镜 shotSize 不同，framing 必须不同");
});

test("缺环境 ID 时立刻报错，不产出半成品 op", () => {
    assert.throws(
        () => planStoryboardWriteOps({ chapterId: "ch1", scene: { ...scene, environmentId: "" } }),
        /CHAPTER_STORYBOARD_ENVIRONMENT/,
    );
});

test("duration trials preserve full-plan results for existing IDs, fitted and impossible Clip counts", () => {
    const options = { chapterId: "fit-1", scene: {
        ...scene,
        beats: Array.from({ length: 19 }, (_, i) => ({ ...scene.beats[i % 2],
            title: `镜头 ${i + 1}`, seconds: [2.7, 3.9, 5.2, 7.4, 2.6][i % 5] })),
    } };
    // Reproduce the former full-plan search as a reference for the public result,
    // including diagnostics, Clip IDs, wording and the no-exact-fit behavior.
    for (const fps of [6, 24, 30]) {
        const input = { ...options, fps };
        const candidateCounts = new Map<number, number>();
        for (let t = 4; t <= 15; t += 0.05) {
            const seconds = Number(t.toFixed(2));
            candidateCounts.set(seconds, planStoryboardWriteOps({ ...input, clipSeconds: seconds }).preview.segments);
        }
        for (const [clipSeconds, fitClipCount] of [[undefined, 7], [9.03, 11], [12, 1], [8, 30]] as const) {
            const baseline = planStoryboardWriteOps({ ...input, clipSeconds });
            let best = clipSeconds, difference = Math.abs(baseline.preview.segments - fitClipCount);
            if (difference) for (const [seconds, count] of candidateCounts) {
                const diff = Math.abs(count - fitClipCount);
                if (diff < difference) { best = seconds; difference = diff; }
                if (!difference) break;
            }
            const actual = planStoryboardWriteOps({ ...input, clipSeconds, fitClipCount });
            assert.deepEqual(actual, planStoryboardWriteOps({ ...input, clipSeconds: best }));
            if (!difference) {
                const clipIds = actual.ops[0].segments.map((_, i) => `existing-${i}`);
                assert.deepEqual(planStoryboardWriteOps({ ...input, clipSeconds, fitClipCount, clipIds }),
                    planStoryboardWriteOps({ ...input, clipSeconds: best, clipIds }));
            }
        }
    }
});

test("requested Clip IDs never shorten the planned Shot durations to fit a count",()=>{
    const input={chapterId:"duration-preservation",pacing:"slow" as const,clipSeconds:10,scene:{...scene,
        beats:Array.from({length:3},(_,i)=>({title:"镜"+i,action:"保持动作",seconds:8}))}};
    const natural=planStoryboardWriteOps(input);
    assert.equal(natural.preview.totalSeconds,24);
    assert.throws(()=>planStoryboardWriteOps({...input,clipIds:["one"]}),/STORYBOARD_WRITE_CLIP_IDS_MISMATCH/);
    assert.throws(()=>planStoryboardWriteOps({...input,clipIds:["one","two"]}),/STORYBOARD_WRITE_CLIP_IDS_MISMATCH/);
    const exact=planStoryboardWriteOps({...input,clipIds:["one","two","three"]});
    assert.deepEqual(exact.ops[0].shots.map(s=>s.duration_frames),natural.ops[0].shots.map(s=>s.duration_frames));
});

test("fixed count reboxes contiguous Shots without changing frames or dialogue",()=>{
    const input={chapterId:"duration-rebox",pacing:"slow" as const,clipSeconds:5,scene:{...scene,
        beats:Array.from({length:4},(_,i)=>({title:"镜"+i,action:"保持动作",seconds:5,speaker:"甲",dialogue:"好。"}))}};
    const natural=planStoryboardWriteOps(input);
    const exact=planStoryboardWriteOps({...input,clipIds:["one","two"]});
    assert.deepEqual(exact.ops[0].shots,natural.ops[0].shots);
    assert.equal(exact.preview.totalSeconds,natural.preview.totalSeconds);
    assert.deepEqual(exact.ops[0].segments.map(s=>s.shot_ids.length),[2,2]);
});
