import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { assertPackMode, orderedPackGroups, packImageType, packStoryboard, toPackShot, buildDirectorPack, composeSegmentPrompt, packSegmentsToShotRows, packSummary, parseDirectorPack, pickSegmentPrompt, segmentFromShotGroup, splitTimedLines } from "./director-pack";
import { packToZip, readPackHeader, zipToPack } from "./director-pack-io";

/** 导演大师真实产出的包（本机存在才跑，CI 上跳过）。 */
const REAL_PACK = "E:/daoyanwork/director/projects/prj_c433366ee9f84e0f8ce40e3bb73f4db7/director-packs/E01.mmxpack.zip";

test("段提示词按累计时间拼成「0–6秒：…」", () => {
    const text = composeSegmentPrompt([
        { camera: "中景", visual: "陈灯提灯走进义庄", durationSec: 6 },
        { camera: "特写", visual: "灯纸上的名字", durationSec: 4 },
    ], 24);
    assert.equal(text, "0–6秒：中景。陈灯提灯走进义庄\n6–10秒：特写。灯纸上的名字");
});

test("段提示词优先级：画布视频提示词 > 编译产物 > 旧稿 > 分镜拼稿", () => {
    assert.equal(pickSegmentPrompt(["  画布视频提示词 ", "编译产物"], "分镜拼稿"), "画布视频提示词");
    assert.equal(pickSegmentPrompt([undefined, "编译产物"], "分镜拼稿"), "编译产物");
    assert.equal(pickSegmentPrompt(["", "  "], "分镜拼稿"), "分镜拼稿");
});

test("画布 Clip → 包段落：时长/帧数/累计起点自洽", () => {
    const first = segmentFromShotGroup({ index: 0, id: "seg-1", prompt: "0–6秒：…", durationSec: 6, fps: 24, start: 0 });
    const second = segmentFromShotGroup({ index: 1, id: "seg-2", prompt: "6–12秒：…", durationSec: 5.5, fps: 24, start: 6, continuityFromPrev: true });
    assert.equal(first.frameCount, 144);
    assert.equal(first.length, 144);
    assert.equal(second.frameCount, 132);
    assert.equal(second.start, 6);
    assert.equal(second.continuityFromPrev, true);
});

test("打包 → 解包 原样回来（含 output 与段落）", () => {
    const pack = buildDirectorPack({
        title: "第 1 集",
        output: { width: 1280, height: 720, fps: 24, continuityEnabled: true, continuityOverlapFrames: 22 },
        segments: [
            segmentFromShotGroup({ index: 0, id: "sh_1", prompt: "0–6秒：中景。陈灯提灯", durationSec: 6, fps: 24, start: 0 }),
            segmentFromShotGroup({ index: 1, id: "sh_2", prompt: "6–12秒：特写。灯纸", durationSec: 6, fps: 24, start: 6, continuityFromPrev: true }),
        ],
    });
    const zip = packToZip(pack);
    const back = zipToPack(zip);
    assert.equal(back.timeline.segments.length, 2);
    assert.equal(back.timeline.segments[1].prompt, "6–12秒：特写。灯纸");
    assert.equal(back.timeline.segments[1].continuityFromPrev, true);
    assert.deepEqual(back.timeline.output, pack.timeline.output);
    const header = readPackHeader(zip);
    assert.equal(header.format, "minimax-h3-director-pack");
    assert.equal(header.segments, 2);
    assert.equal(header.output.fps, 24);
});

test("段 → 镜头行：秒数来自 frameCount，空提示词的段被丢掉", () => {
    const rows = packSegmentsToShotRows([
        { id: "a", prompt: "第一段内容", negativePrompt: "", durationSec: 6, frameCount: 144, length: 144, start: 0, taskType: "", refs: [], refAudios: [], refVideos: [], continuityFromPrev: false },
        { id: "b", prompt: "   ", negativePrompt: "", durationSec: 6, frameCount: 144, length: 144, start: 6, taskType: "", refs: [], refAudios: [], refVideos: [], continuityFromPrev: true },
    ], 24);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].seconds, 6);
    assert.equal(rows[0].visual, "第一段内容");
});

test("段内「0–6秒：…」按行拆成镜头，正文去掉时间前缀", () => {
    const beats = splitTimedLines("0–6秒：全景。狄府木牌在右侧。\n6–12秒：特写。灯纸上的名字");
    assert.equal(beats.length, 2);
    assert.equal(beats[0].seconds, 6);
    assert.equal(beats[0].visual, "全景。狄府木牌在右侧。");
    assert.equal(beats[1].seconds, 6);
    assert.deepEqual(splitTimedLines("没有任何时间前缀的一段话"), []);
});

test("真实 E01 包：25 段拆成镜头后，每个镜头正文都不再带「N–M秒：」前缀", { skip: !existsSync(REAL_PACK) }, () => {
    const pack = zipToPack(new Uint8Array(readFileSync(REAL_PACK)));
    const rows = packSegmentsToShotRows(pack.timeline.segments, pack.timeline.output.fps);
    assert.ok(rows.length > pack.timeline.segments.length, `应该拆出更多镜头，实测 ${rows.length}`);
    assert.ok(rows.every(row => !/^\d+(\.\d+)?\s*[–-]/.test(row.visual)), "镜头正文不应再带时间前缀");
    assert.ok(rows.every(row => row.seconds >= 0.5 && row.seconds <= 15));
});

test("空包/坏包要报错，不要静默产出空分镜", () => {
    assert.throws(() => parseDirectorPack({ pack: { format: "something-else" }, timeline: {} }), /不是导演包/);
    assert.throws(() => parseDirectorPack({ pack: { format: "minimax-h3-director-pack", formatVersion: 9 }, timeline: {} }), /版本/);
});

test("能读导演大师真实产出的 E01 包", { skip: !existsSync(REAL_PACK) }, () => {
    const pack = zipToPack(new Uint8Array(readFileSync(REAL_PACK)));
    const summary = packSummary(pack);
    assert.equal(pack.pack.format, "minimax-h3-director-pack");
    assert.equal(summary.segmentCount, 25);
    assert.ok(summary.totalSeconds > 100, `总时长应该合理，实测 ${summary.totalSeconds}`);
    assert.equal(pack.timeline.output.fps, 24);
    assert.ok(pack.timeline.segments[0].prompt.length > 20);
});

const fixturePack = () => buildDirectorPack({
    title: "往返测试",
    output: { width: 1280, height: 720, fps: 24, continuityEnabled: true, continuityOverlapFrames: 22 },
    segments: [segmentFromShotGroup({ index: 0, id: "seg", prompt: "六段式正文，不含时间行", durationSec: 12, fps: 24, start: 0 })],
});

test("结构化镜头往返保持帧数、机位、同镜多句对白，且不携带私有运行状态", () => {
    const pack = fixturePack();
    const dialogues = [{ speaker: "甲", text: "来了吗？" }, { speaker: "乙", text: "刚到。" }];
    const camera = { description: "跟拍", framing: "WS", editorial_reason: "交代入口", lens_mm: 35, sensor_basis: "S35", shutter_angle: 144 };
    for (let first = 1; first < 288; first += 13) {
        pack.timeline.shots = [
            toPackShot({ title: "镜一", visual: "开门", camera, dialogues, storageKey: "private", state: { promptStatus: "ready" } }, "seg", 1, "门厅", first),
            toPackShot({ title: "镜二", visual: "抬眼" }, "seg", 1, "门厅", 288 - first),
        ];
        const shots = packStoryboard(zipToPack(packToZip(pack)).timeline);
        assert.deepEqual(shots.map(shot => shot.durationFrames), [first, 288 - first]);
        assert.deepEqual(shots[0].camera, camera);
        assert.deepEqual(shots[0].dialogues, dialogues);
        assert.equal(shots[0].sceneName, "门厅");
        assert.ok(!JSON.stringify(shots).includes("private"));
        assert.ok(!JSON.stringify(shots).includes("promptStatus"));
    }
});

test("损坏或未来版扩展不能偷偷降级成一镜，旧包仍按时间行恢复", () => {
    const { timeline } = fixturePack();
    assert.equal(packStoryboard(timeline)[0].durationFrames, 288);
    timeline.segments[0].prompt = "0–6秒：开门\n6–12秒：回头";
    assert.deepEqual(packStoryboard(timeline).map(shot => shot.durationFrames), [144, 144]);
    timeline.shots = [toPackShot({ visual: "坏帧数" }, "seg", 0, "大门", 287)];
    assert.throws(() => packStoryboard(timeline), /帧数/);
    timeline.shots = [{ format: "infinite-canvas-shot-v2" }];
    assert.throws(() => packStoryboard(timeline), /版本/);
    timeline.shots = [];
    timeline.segments.push({ ...timeline.segments[0] });
    assert.throws(() => packStoryboard(timeline), /重复/);
});

test("按 index 而非压缩顺序还原 Picture，角色与重复图片独立；拒绝缺图、重复号和缺号", () => {
    const pack = fixturePack();
    const group = pack.groups[0];
    const image = (name: string) => ({ name, bytes: new Uint8Array([255, 216, 255, 225]) });
    const ref = (fileName: string, index: number) => ({ index, type: "input" as const, fileName, imageFile: "asset_groups/01/" + fileName, subfolder: "asset_groups/01" });
    group.images = [image("b"), image("a")];
    group.segment.refs = [{ ...ref("b", 1), role: "prop" }, { ...ref("a", 0), role: "scene" }, ref("b", 2)];
    const back = zipToPack(packToZip(pack));
    assert.deepEqual(orderedPackGroups(back)[0].images.map(image => [image.name, image.role]), [["a", "scene"], ["b", "prop"], ["b", "other"]]);
    for (const index of [0, 4]) {
        group.segment.refs = [ref("a", 0), ref("b", index)];
        assert.throws(() => orderedPackGroups(pack), /序号/);
    }
    group.segment.refs = [ref("a", 0), ref("c", 1)];
    assert.throws(() => orderedPackGroups(pack), /缺少/);
});

test("仅接收支持的媒体字节与模式，不把 JPEG/WebP 硬标 PNG，不把 T2V 静默改为 Ref2VA", () => {
    assert.equal(packImageType(Uint8Array.from([255, 216, 255])).mime, "image/jpeg");
    assert.equal(packImageType(new TextEncoder().encode("RIFF0000WEBP")).mime, "image/webp");
    assert.equal(packImageType(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])).mime, "image/png");
    assert.throws(() => packImageType(new Uint8Array()), /格式不符/);
    for (const mode of ["t2va", "I2V", "T2V"]) assert.throws(() => assertPackMode(mode), /Ref2VA/);
    const pack = fixturePack();
    pack.timeline.segments[0].refVideos = ["clip.mp4"];
    assert.throws(() => orderedPackGroups(pack), /音视频/);
});
