import assert from "node:assert/strict";
import test from "node:test";
import { buildChapterDemandPrompt, parseChapterDemand } from "@basketikun/canvas-agent/drama/chapter-demand";
import { planChapterStoryboard, toSceneStoryboardOps } from "@basketikun/canvas-agent/drama/chapter-storyboard";
import { alignTimedStoryboard, readTimedStoryboard } from "./timed-storyboard.js";

const source = [
    "题记：“这里不是对白。”",
    "| 镜号 / 时长 | 景别运镜与画面动作 | 台词与音效 | AI 视频提示词（即梦/可灵/Vidu/Runway 通用） |",
    "| 第一幕 · 雨夜（00:00–00:09） |",
    "| 0100:00–00:04 (4s) | 甲问：“谁？” | 甲：“走吗？” 乙：“走！”音效：门响。 | 推近。 |",
    "| 0200:04–00:09 (5s) | 乙推门 | 音效：风声。 | 拉远。 |",
].join("\r\n");
const rows = readTimedStoryboard(source)!;
const beats = [
    { title: "问", action: "垂眸发问", seconds: 3, sourceShotNumber: 1, speaker: "甲", dialogue: "走吗？" },
    { title: "开门", action: "转身开门", seconds: 3, sourceShotNumber: 2 },
];
const parse = (input: unknown[]) => parseChapterDemand(JSON.stringify({
    demand: "雨夜", scenes: [{ environmentId: "room", sceneName: "大厅", beats: input }],
})).scenes;
const prompt = { chapterTitle: "雨夜", chapterBody: source, environments: [{ id: "room", name: "大厅" }] };

test("HTML 合并镜号与时码；复述动作仍按原镜号保留秒数、双人对白和无台词镜", () => {
    assert.match(buildChapterDemandPrompt({ ...prompt, timedShotCount: 2 }).system, /sourceShotNumber/);
    assert.equal(rows.length, 2);
    const draft = parse(beats);
    const scenes = alignTimedStoryboard(draft, rows)!;
    assert.deepEqual(draft, parse(beats));
    const plan = planChapterStoryboard({ chapterId: "1", fps: 24, scenes, pacing: "rapid" });
    const shots = toSceneStoryboardOps(plan, new Map())[0].shots;
    assert.deepEqual(shots.map(shot => shot.duration_frames), [96, 120]);
    assert.deepEqual(shots[0].dialogues, [{ speaker: "甲", text: "走吗？" }, { speaker: "乙", text: "走！" }]);
    assert.equal(shots[1].dialogues, undefined);
});

test("整表拒绝乱码、时码矛盾、缺号、调序、重复编号、错镜、编造对白；不在前几镜部分生效", () => {
    for (const bad of [
        source.replace("台词与音效", "批注"), source.replace("00:09 (5s)", "00:08 (5s)"),
        source.replace("0200:04", "0200:03"), source.replace("0200:04", "0300:04"),
        source.replace("乙：“走！”", "乙：走！"), source.replace(" | 拉远。", ""),
        source + "\n| 0300:09 |", source + "\n" + source,
    ]) assert.equal(readTimedStoryboard(bad), undefined);
    for (const bad of [
        beats.slice(0, 1), [...beats, beats[1]], [...beats].reverse(),
        [beats[0], { ...beats[1], sourceShotNumber: 1 }],
        [beats[0], { ...beats[1], sourceShotNumber: undefined }],
        [beats[0], { ...beats[1], sourceShotNumber: "2" }],
        [beats[0], { ...beats[1], action: rows[0].action }],
        [beats[0], { ...beats[1], dialogue: "再见。" }],
    ]) assert.equal(alignTimedStoryboard(parse(bad), rows), undefined);
});

test("无镜号仅允许唯一原文精确匹配；普通小说走原节奏，模型自行指定时长锁无效", () => {
    const old = beats.map((beat, i) => ({ ...beat, sourceShotNumber: undefined, action: rows[i].action }));
    assert.ok(alignTimedStoryboard(parse(old), rows));
    assert.equal(alignTimedStoryboard(parse([...old].reverse()), rows), undefined);
    assert.equal(alignTimedStoryboard(parse(old), [rows[0], rows[0]]), undefined);
    assert.equal(alignTimedStoryboard(parse(old.map(beat => ({ ...beat, action: "复述" }))), rows), undefined);
    assert.equal(readTimedStoryboard("甲说：“等我。”"), undefined);
    assert.doesNotMatch(buildChapterDemandPrompt({ ...prompt, chapterBody: "普通小说" }).system, /sourceShotNumber/);
    const normal = { action: "推门", seconds: 10 };
    const fake = { ...normal, timedSource: { seconds: 12, dialogues: rows[0].dialogues } };
    assert.deepEqual(parse([fake]), parse([normal]));
    const plan = planChapterStoryboard({ chapterId: "1", fps: 24, scenes: parse([fake]), pacing: "rapid" });
    assert.ok(plan.shots[0].duration_frames < 10 * 24);
});

test("15 秒长对白完整保留、单 Clip 不溢出，16 秒原表不锁定", () => {
    const text = "长".repeat(100);
    const table = [source.split("\r\n")[1], "| 0100:00–00:15 (15s) | 独白 | 甲：“" + text + "” | 推近。 |"].join("\n");
    const scenes = alignTimedStoryboard(parse([{ action: "甲自述", sourceShotNumber: 1 }]), readTimedStoryboard(table)!)!;
    const plan = planChapterStoryboard({ chapterId: "1", fps: 24, scenes, segmentMode: "auto" });
    assert.equal(plan.shots[0].duration_frames, 360);
    assert.equal(plan.segments.length, 1);
    assert.deepEqual(toSceneStoryboardOps(plan, new Map())[0].shots[0].dialogues, [{ speaker: "甲", text }]);
    assert.equal(readTimedStoryboard(table.replace("00:15 (15s)", "00:16 (16s)")), undefined);
});
