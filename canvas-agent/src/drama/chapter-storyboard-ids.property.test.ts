/**
 * 属性测试：章节分镜计划的稳定 ID 不变量。
 *
 * 对应历史 bug 区：重跑产生重复镜头 ID、Clip 分组漂移、加场后旧镜头 ID 变化。
 * 钉住的不变量（纯函数，无库、无模型）：
 * 1. 确定性：同一输入跑两次，Shot/Clip 的 ID、分组与顺序完全一致。
 * 2. 唯一性：Shot ID 互不重复，Clip ID 互不重复。
 * 3. 覆盖与顺序：每个 Shot 恰好属于一个 Clip；Clip 的 shot_ids 展平后与 Shot 顺序一致。
 * 4. 时长硬限：单镜与单段都落在编译器的帧数硬限内（单段不超过 15 秒上限）。
 * 5. 隔离性：追加一个无关新场次，不改变既有场次的任何 Shot ID 与时长。
 * 6. planStoryboardWriteOps：给出 clipIds 时按位置重排 Clip ID；分段数与 clipIds
 *    不一致时必须在前端化报错（STORYBOARD_WRITE_CLIP_IDS_MISMATCH），不交给后端 400。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
    planChapterStoryboard,
    planStoryboardWriteOps,
    type ChapterBeat,
    type ChapterScenePlan,
    type ChapterStoryboardInput,
} from "./chapter-storyboard.js";

function mulberry32(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

const VISUAL_POOL = [
    "清晨的实验室里，主角推开门走到实验台前，镜头缓缓横摇，窗外阳光斜射进来，尘埃在光柱里浮动。",
    "雨夜的巷口，配角撑着黑伞站立，霓虹灯在积水中碎成色块，远处警笛声由远及近。",
    "会议室长桌尽头，主讲人翻开文件夹站起，其他人抬头注视，投影仪的风扇声清晰可闻。",
    "黄昏的天台边缘，两人并肩而坐，城市灯火在脚下铺展，风吹动衣角与碎发。",
    "地下车库的回廊，主角放慢脚步，脚步声在混凝土墙之间回荡，头顶灯管间歇闪烁。",
    "老式图书馆的中庭，阳光穿过玻璃穹顶洒在书架上，主角踮脚抽取高处的旧书。",
    "渔港码头清晨，船工收拢缆绳，海鸥掠过桅杆，货船汽笛拉响，木板在脚下吱呀作响。",
    "医院走廊尽头的病房门口，家属站立沉默，推车的轮声滚过地砖，指示灯透出冷白的光。",
];

function randomBeat(rand: () => number, index: number): ChapterBeat {
    const beat: ChapterBeat = {
        title: `镜头 ${index + 1}`,
        visual: VISUAL_POOL[Math.floor(rand() * VISUAL_POOL.length)],
        seconds: Number((1 + rand() * 9).toFixed(2)),
    };
    if (rand() < 0.4) {
        beat.dialogue = `这是第${index + 1}镜的台词内容，长度不一，用来触发时长拟合与说话人写入。`;
        beat.speaker = rand() < 0.5 ? "主角" : "配角";
    }
    if (rand() < 0.5) beat.shotSize = ["特写", "近景", "中景", "全景", "远景"][Math.floor(rand() * 5)];
    if (rand() < 0.3) beat.camera = "缓推";
    return beat;
}

function randomScene(rand: () => number, sceneIndex: number): ChapterScenePlan {
    const count = 3 + Math.floor(rand() * 6);
    return {
        sceneKey: `scene-${sceneIndex}`,
        sceneName: `场次 ${sceneIndex + 1}`,
        environmentId: `env-${sceneIndex}`,
        beats: Array.from({ length: count }, (_, index) => randomBeat(rand, index)),
    };
}

function randomInput(rand: () => number, seed: number, sceneCount: number): ChapterStoryboardInput {
    return {
        chapterId: `chapter-${seed}`,
        scenes: Array.from({ length: sceneCount }, (_, index) => randomScene(rand, index)),
        clipSeconds: 8 + Math.floor(rand() * 7),
    };
}

test("property: 确定性——同一输入两次规划的 Shot/Clip ID、分组与顺序一致", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
        const rand = mulberry32(seed);
        const input = randomInput(rand, seed, 1 + (seed % 3));
        const first = planChapterStoryboard(structuredClone(input));
        const second = planChapterStoryboard(structuredClone(input));
        assert.deepEqual(second.shots.map(shot => shot.id), first.shots.map(shot => shot.id), `seed ${seed}`);
        assert.deepEqual(second.segments, first.segments, `seed ${seed}`);
        assert.equal(second.totalFrames, first.totalFrames, `seed ${seed}`);
        assert.equal(second.totalSeconds, first.totalSeconds, `seed ${seed}`);
    }
});

test("property: 唯一性、覆盖与顺序、单段不超 15 秒硬上限", () => {
    for (let seed = 1; seed <= 20; seed += 1) {
        const rand = mulberry32(seed);
        const input = randomInput(rand, seed, 1 + (seed % 3));
        const plan = planChapterStoryboard(input);
        const shotIds = plan.shots.map(shot => shot.id);
        assert.equal(new Set(shotIds).size, shotIds.length, `seed ${seed}: Shot ID 重复`);
        const segmentIds = plan.segments.map(segment => segment.id);
        assert.equal(new Set(segmentIds).size, segmentIds.length, `seed ${seed}: Clip ID 重复`);
        assert.deepEqual(
            plan.segments.flatMap(segment => segment.shot_ids),
            shotIds,
            `seed ${seed}: Clip 分组未完整覆盖 Shot 或顺序漂移`,
        );
        const fps = 24;
        for (const shot of plan.shots) {
            assert.ok(shot.duration_frames >= 1 && shot.duration_frames <= 15 * fps, `seed ${seed}: 单镜帧数越界 ${shot.duration_frames}`);
            assert.equal(shot.duration_seconds, Number((shot.duration_frames / fps).toFixed(3)), `seed ${seed}: duration_seconds 与帧数不一致`);
        }
        for (const segment of plan.segments) {
            assert.ok(segment.shot_ids.length >= 1, `seed ${seed}: 空 Clip`);
            const frames = segment.shot_ids.reduce((sum, id) => sum + (plan.shots.find(shot => shot.id === id)?.duration_frames ?? 0), 0);
            assert.ok(frames <= 15 * fps, `seed ${seed}: Clip 超过 15 秒硬上限`);
        }
    }
});

test("property: 隔离性——追加无关新场次不改变既有场次的 Shot ID 与时长", () => {
    for (let seed = 1; seed <= 10; seed += 1) {
        const rand = mulberry32(seed * 977);
        const baseScenes = Array.from({ length: 2 }, (_, index) => randomScene(rand, index));
        const base = planChapterStoryboard({ chapterId: `chapter-${seed}`, scenes: baseScenes });
        const extra = randomScene(rand, 9);
        const extended = planChapterStoryboard({ chapterId: `chapter-${seed}`, scenes: [...baseScenes, extra] });
        for (const shot of base.shots) {
            const match = extended.shots.find(candidate => candidate.id === shot.id);
            assert.ok(match, `seed ${seed}: 既有 Shot ${shot.id} 消失`);
            assert.equal(match.scene_id, shot.scene_id);
            assert.equal(match.duration_frames, shot.duration_frames);
        }
        assert.equal(extended.shots.length, base.shots.length + extra.beats.length);
    }
});

test("property: planStoryboardWriteOps 位置重排 Clip ID，分段数不符必须拒绝", () => {
    const rand = mulberry32(4242);
    const scene = randomScene(rand, 0);
    const base = { chapterId: "chapter-write-ops", scene };
    const probe = planStoryboardWriteOps(base);
    const count = probe.preview.segments;
    assert.ok(count >= 1, "探测调用至少应得到一个分段");
    const clipIds = Array.from({ length: count }, (_, index) => `fixed-clip-${index}`);
    const result = planStoryboardWriteOps({ ...base, clipIds });
    const segments = ((result.ops[0] as { segments?: Array<{ id: string }> }).segments) ?? [];
    assert.equal(segments.length, count);
    assert.deepEqual(segments.map(segment => segment.id), clipIds);

    // 25 镜、单 clipId：等分装箱因单镜下限被跳过，贪心分段数必然多于 1 → 必须报 MISMATCH。
    const manyRand = mulberry32(777);
    const bigScene: ChapterScenePlan = {
        sceneKey: "scene-big",
        environmentId: "env-big",
        beats: Array.from({ length: 25 }, (_, index) => randomBeat(manyRand, index)),
    };
    assert.throws(
        () => planStoryboardWriteOps({ chapterId: "chapter-mismatch", scene: bigScene, clipIds: ["only-one"] }),
        /STORYBOARD_WRITE_CLIP_IDS_MISMATCH/,
    );
});