import test from "node:test";
import assert from "node:assert/strict";
import { activePreviewShotIndex, composeClipSeconds, finalClipSlots, finalPreviewTimeline, formatPreviewTimecode, previewShotWindow } from "./studio-final-preview";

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

test("成片预览：单段时间轴投影的时间从 0 起", () => {
    const { shots, totalSec } = finalPreviewTimeline(source, clips, { segmentIndex: 1 });
    assert.equal(totalSec, 4);
    assert.deepEqual(shots.map((s) => [s.no, s.start, s.end]), [[3, 0, 1], [4, 1, 4]]);
});

test("待合成预览按当前 Clip 的实测时间高亮全集行，不跨到尚无视频的段", () => {
    const { shots } = finalPreviewTimeline(source, [clips[1]], { videoDuration: 14 });
    assert.deepEqual(shots.map(shot => shot.no), [1, 2, 3, 4]);
    assert.equal(activePreviewShotIndex(shots, 0, { segmentIndex: 0, duration: 0 }), -1);
    assert.equal(activePreviewShotIndex(shots, 0, { segmentIndex: 1, duration: 8 }), 2);
    assert.equal(activePreviewShotIndex(shots, 2, { segmentIndex: 1, duration: 8 }), 3);
    assert.deepEqual(previewShotWindow(shots[3], 8), { start: 2, end: 8 });
    assert.equal(activePreviewShotIndex(shots, 99, { segmentIndex: 1, duration: 8 }), 3);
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
    assert.deepEqual(finalPreviewTimeline({ shots: [] }), { shots: [], totalSec: 0, segments: [] });
    assert.equal(formatPreviewTimecode(30.249), "00:30.249");
    assert.equal(formatPreviewTimecode(125.06), "02:05.060");
    const { shots } = finalPreviewTimeline(source, clips);
    assert.equal(activePreviewShotIndex(shots, 0), 0);
    assert.equal(activePreviewShotIndex(shots, 2.4), 1);
    assert.equal(activePreviewShotIndex(shots, 30), 3);
    assert.equal(activePreviewShotIndex([], 1), -1);
});

test("缺段不能让旧片冒充当前段；后出片的镜号、批注 key 和视频身份与全集相同", () => {
    const media = [clips[1], { ...clips[0], id: "seg1", targetId: "retired" }];
    const all = finalPreviewTimeline(source, media).shots;
    assert.deepEqual(all.map(shot => shot.clipKey), ["", "", "video:b", "video:b"]);
    const partial = finalPreviewTimeline(source, media, { segmentIndex: 1 }).shots;
    const identity = ({ key, no, videoKey }: typeof all[number]) => [key, no, videoKey];
    assert.deepEqual(partial.map(identity), all.slice(2).map(identity));
    assert.equal(partial[0].start, 0);
    assert.deepEqual(finalClipSlots(source, media), [undefined, clips[1]]);
});

test("合成按当前段序和完整 H3 地址取片，不能借同名旧段补缺", () => {
    const groups = [{ id: "seg1", nodeId: "h3", segmentId: "c1" }];
    const old = { ...clips[0], nodeId: "other", storageKey: "video:old" };
    const next = { ...clips[0], nodeId: "h3", targetId: undefined };
    assert.deepEqual(finalClipSlots(source, [clips[1], old], groups), [undefined, clips[1]]);
    assert.deepEqual(finalClipSlots(source, [clips[1], old, next], groups), [next, clips[1]]);
    assert.deepEqual(finalClipSlots(source, [clips[1], { ...next, targetId: "elsewhere" }], groups), [undefined, clips[1]]);
    assert.deepEqual(finalPreviewTimeline(source, [clips[1], old, next], { clipGroups: groups }).shots.map(s => s.clipKey),
        ["video:a", "video:a", "video:b", "video:b"]);
});

test("无制作绑定时兼容精确旧段 ID，不猜冲突投影或无效媒体", () => {
    const legacy = { id: "seg1", storageKey: "video:legacy" };
    const conflict = { ...clips[1], nodeId: "other", storageKey: "video:old" };
    const image = { ...clips[0], storageKey: "image:pic" };
    assert.deepEqual(finalClipSlots(source, [legacy, image, clips[1], conflict]), [legacy, undefined]);
});

test("缺 story_order 回退到全片镜号；无镜头的段不拿别段的镜头显示", () => {
    const draft = { ...source, shots: source.shots.map(({ story_order, ...shot }) => shot) };
    assert.deepEqual(finalPreviewTimeline(draft, clips, { segmentIndex: 1 }).shots.map(s => s.no), [3, 4]);
    const empty = { ...source, segments: [...source.segments, { id: "seg3", shot_ids: [] }] };
    assert.deepEqual(finalPreviewTimeline(empty, clips, { segmentIndex: 2 }).shots, []);
});

test("剧内最小 story_order 为 6 仍按 1–4 编号，分段/成片共用且不改原批注 key", () => {
    const [s1, s2, s3, s4] = source.shots.map((shot, index) => ({ ...shot, story_order: [6, 7, 11, 15][index] }));
    const draft = { ...source, shots: [s3, s4, s1, s2] };
    const { shots } = finalPreviewTimeline(draft, clips, { videoDuration: 9 });
    const identity = ({ key, id, no }: typeof shots[number]) => [key, id, no];
    assert.deepEqual(shots.map(identity), [["s1:0", "s1", 1], ["s2:1", "s2", 2], ["s3:2", "s3", 3], ["s4:3", "s4", 4]]);
    assert.deepEqual(finalPreviewTimeline(draft, clips, { segmentIndex: 1 }).shots.map(identity), shots.slice(2).map(identity));
    assert.deepEqual(draft.shots.map(shot => shot.story_order), [11, 15, 6, 7]);
});

test("合成切点按实际生成时长（videoDurationSec），缺失才回退分镜计划秒数", () => {
    assert.equal(composeClipSeconds({ duration: 13, videoDurationSec: 13.7 }), 13.7);
    assert.equal(composeClipSeconds({ duration: 13 }), 13);
    assert.equal(composeClipSeconds({ duration: 0, videoDurationSec: 0 }), 0);
    assert.equal(composeClipSeconds(undefined), 0);
    // 预览段边界同样按实际生成时长排布，不再按计划 13s 缩放。
    const { totalSec } = finalPreviewTimeline(source, [
        { id: "c1", targetId: "seg1", storageKey: "video:a", duration: 6, videoDurationSec: 6.7 },
        { id: "c2", targetId: "seg2", storageKey: "video:b", duration: 4, videoDurationSec: 4.5 },
    ]);
    assert.equal(Math.round(totalSec * 10) / 10, 11.2);
});

test("混合已知/未知镜长仍严格落在本段内；后续段和海报坐标不重叠", () => {
    const draft = {...source, shots: source.shots.map((shot, i) => i === 1 ? {...shot,duration_frames:0} : shot)};
    const {shots,segments,totalSec}=finalPreviewTimeline(draft,[
        {...clips[0],videoDurationSec:6.7}, {...clips[1],videoDurationSec:4.5}
    ]);
    assert.equal(shots[0].start,0);
    assert.equal(shots[0].end,3.35);
    assert.equal(shots[1].clipStart,3.35);
    assert.equal(shots[1].end,shots[2].start);
    assert.equal(shots[1].clipEnd,6.7);
    assert.equal(segments[0].end,segments[1].start);
    assert.equal(totalSec,11.2);
    assert.equal(segments[0].durationSource,"media");
    assert.equal(shots[3].end,totalSec);
    assert.equal(activePreviewShotIndex(shots,6.7),2);
});

test("没有镜头的已编排段保留时长，不将真实空窗高亮成下一镜；丢失归档不可播放", () => {
    const draft={...source,segments:[source.segments[0],{id:"gap",shot_ids:[],duration_frames:24},source.segments[1]]};
    const {shots,segments}=finalPreviewTimeline(draft,[clips[0],{...clips[1],outputState:"archive_missing"}]);
    assert.equal(segments[1].duration,1);
    assert.equal(segments[1].firstShot,undefined);
    assert.equal(segments[2].playable,false);
    assert.equal(shots[2].clipKey,"");
    assert.equal(activePreviewShotIndex(shots,6.5),-1);
});

test("ms-only shot and formal frame shot use seconds weighting, not mixed-frame arithmetic",()=>{
    const mixed={fps_num:25,fps_den:1,shots:[{id:"a",durationMs:4000,story_order:0},{id:"b",duration_frames:25,durationMs:3000,story_order:1}],segments:[{id:"segment",shot_ids:["a","b"]}]};
    const {shots,totalSec}=finalPreviewTimeline(mixed,[{id:"clip",targetId:"segment",storageKey:"video:example",duration:5}]);
    assert.equal(totalSec,5);assert.deepEqual(shots.map(s=>[s.start,s.end]),[[0,4],[4,5]]);
});
