import test from "node:test";
import assert from "node:assert/strict";
import { activePreviewShotIndex, finalPreviewTimeline, formatPreviewTimecode } from "./studio-final-preview";

const source = {
    fps_num: 24,
    fps_den: 1,
    shots: [
        { id: "s1", story_order: 0, duration_frames: 48, visual: "医生拿出芯片", action: "医生把芯片举到灯下", imagePrompt: "近景，冷光照亮芯片", camera: { framing: "MS", description: "固定" }, description: "科学家给男孩植入芯片" },
        { id: "s2", story_order: 1, duration_frames: 72, visual: "电脑屏幕亮起", camera: { framing: "CU", description: "推" } },
        { id: "s3", story_order: 2, duration_frames: 24, visual: "讲述者看手机", camera: { framing: "ECU", description: "固定" } },
        { id: "s4", story_order: 3, duration_frames: 72, visual: "两人对坐", camera: { framing: "WS", description: "固定" } },
    ],
    segments: [
        { id: "seg1", shot_ids: ["s1", "s2"] },
        { id: "seg2", shot_ids: ["s3", "s4"] },
    ],
    utterances: [
        { id: "u1", text: "生前在大脑植入芯片", speakerName: "旁白", start: { shotId: "s1" } },
    ],
};
const clips = [
    { id: "c1", targetId: "seg1", storageKey: "video:a", duration: 6 },
    { id: "c2", targetId: "seg2", storageKey: "video:b", duration: 4 },
];

test("成片预览：段视频实测时长做锚点，段内按镜头帧数缩放", () => {
    const { shots, totalSec } = finalPreviewTimeline(source, clips);
    assert.equal(totalSec, 10);
    assert.deepEqual(shots.map((s) => [s.no, s.start, s.end]), [
        [1, 0, 2.4], [2, 2.4, 6], [3, 6, 7], [4, 7, 10],
    ]);
    assert.deepEqual(shots.map((s) => [s.segmentIndex, s.clipKey, s.clipLocalStart]), [
        [0, "video:a", 0], [0, "video:a", 2], [1, "video:b", 0], [1, "video:b", 1],
    ]);
    // 没日志 id 时用 storageKey 当视频身份，段视频换版后身份跟着变。
    assert.deepEqual(shots.map((s) => s.videoKey), ["video:a", "video:a", "video:b", "video:b"]);
    assert.equal(shots[0].dialogue, "生前在大脑植入芯片");
    assert.equal(shots[0].speaker, "旁白");
    assert.equal(shots[0].framing, "MS");
    assert.equal(shots[0].action, "医生把芯片举到灯下");
    assert.equal(shots[0].imagePrompt, "近景，冷光照亮芯片");
    // 老稿没有独立 action 时退回 visual；imagePrompt 缺失不编造。
    assert.equal(shots[1].action, "电脑屏幕亮起");
    assert.equal(shots[1].imagePrompt, "");
});

test("成片预览：段视频身份优先取 generationLogId，同一 media key 重跑也能区分", () => {
    const { shots } = finalPreviewTimeline(source, [
        { id: "c1", targetId: "seg1", storageKey: "video:same", generationLogId: "log-1", duration: 6 },
        { id: "c2", targetId: "seg2", storageKey: "video:b", generationLogId: "log-2", duration: 4 },
    ]);
    assert.deepEqual(shots.map((s) => s.videoKey), ["log-1", "log-1", "log-2", "log-2"]);
});

test("成片预览：播放器实测时长做最终锚点，拼接误差也能同步", () => {
    const { shots, totalSec } = finalPreviewTimeline(source, clips, { videoDuration: 9 });
    assert.equal(totalSec, 9);
    assert.deepEqual(shots.map((s) => Number(s.end.toFixed(3))), [2.16, 5.4, 6.3, 9]);
});

test("成片预览：无成片时单段播放只显示该段镜头，时间从 0 起", () => {
    const { shots, totalSec } = finalPreviewTimeline(source, clips, { segmentIndex: 1 });
    assert.equal(totalSec, 4);
    assert.deepEqual(shots.map((s) => [s.no, s.start, s.end]), [[3, 0, 1], [4, 1, 4]]);
});

test("成片预览：缺 shot_ids/segment_id 时按累计帧窗落段，不丢镜头", () => {
    const loose = {
        fps_num: 24, fps_den: 1,
        shots: source.shots.slice(0, 3),
        segments: [{ id: "a", duration_frames: 48 }, { id: "b", duration_frames: 96 }],
    };
    const { shots } = finalPreviewTimeline(loose, []);
    assert.deepEqual(shots.map((s) => [s.no, s.segmentIndex, s.start, s.end]), [
        [1, 0, 0, 2], [2, 1, 2, 5], [3, 1, 5, 6],
    ]);
});

test("成片预览：无剧情段时全部镜头归一段，仍按真实视频时长缩放", () => {
    const noSegments = { fps_num: 24, fps_den: 1, shots: source.shots.slice(0, 2) };
    const { shots, totalSec } = finalPreviewTimeline(noSegments, [{ storageKey: "video:x", duration: 12 }]);
    assert.equal(totalSec, 12);
    assert.deepEqual(shots.map((s) => [s.start, s.end]), [[0, 4.8], [4.8, 12]]);
});

test("成片预览：空镜头不编造，时间码与当前镜吸附", () => {
    assert.deepEqual(finalPreviewTimeline({ shots: [] }), { shots: [], totalSec: 0 });
    assert.equal(formatPreviewTimecode(30.249), "00:30.249");
    assert.equal(formatPreviewTimecode(125.06), "02:05.060");
    const { shots } = finalPreviewTimeline(source, clips);
    assert.equal(activePreviewShotIndex(shots, 0), 0);
    assert.equal(activePreviewShotIndex(shots, 2.4), 1);
    assert.equal(activePreviewShotIndex(shots, 30), 3);
    assert.equal(activePreviewShotIndex([], 1), -1);
});
