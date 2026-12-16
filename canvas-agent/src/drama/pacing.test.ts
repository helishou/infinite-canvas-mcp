import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    AverageShotSeconds,
    BoundsMs,
    DefaultShotMs,
    DialogueDense,
    DialogueStandard,
    DurationOptions,
    fitDialogue,
    ImportedShotMs,
    MaxSegmentShots,
    MaxStoryboardShotSeconds,
    MinSegmentShots,
    Segment,
    SegmentAuto,
    SegmentFixed,
    SegmentLimits,
    SegmentRange,
    SegmentShotsForVideo,
    segmentLimits,
    segmentTitle,
    ShotMs,
    SnapVideoSeconds,
    durationBounds,
    SpokenMs,
    TargetSeconds,
    NormalizeName,
    Normalized,
    PacingFast,
    PacingRapid,
    PacingSlow,
    dialogueRules,
    pacingRules,
} from "./pacing";

const equal = assert.equal;
const deepEqual = assert.deepEqual;
const greater = (value: number, minimum: number) => assert.ok(value >= minimum, `${value} >= ${minimum}`);
const less = (value: number, maximum: number) => assert.ok(value <= maximum, `${value} <= ${maximum}`);

/** 把段数组压成可比较的 [Start, End, Title] 元组。 */
const shape = (segments: Segment[]) => segments.map((s) => [s.Start, s.End, s.Title]);

/** 构造 DurationOptions，字段缺省按 Go 零值。 */
const opts = (o: Partial<DurationOptions> = {}): DurationOptions => ({
    Values: o.Values ?? [],
    Min: o.Min ?? 0,
    Max: o.Max ?? 0,
    Step: o.Step ?? 0,
});

/** 构造 SegmentLimits，字段缺省按 Go 零值。 */
const limits = (o: Partial<SegmentLimits> = {}): SegmentLimits => ({
    Mode: o.Mode ?? SegmentAuto,
    MinMs: o.MinMs ?? 0,
    MaxMs: o.MaxMs ?? 0,
});

describe("pacingRules 五档边界（storyboard.go:222-228）", () => {
    const cases: Array<[string, number, number, number]> = [
        [PacingRapid, 1500, 3000, 2.0],
        [PacingFast, 1500, 4000, 2.5],
        ["standard", 2000, 6000, 3.5],
        ["relaxed", 2500, 8000, 4.5],
        [PacingSlow, 3000, 10000, 5.5],
    ];

    it("各档保留展示名称", () => {
        assert.equal(typeof pacingRules[PacingRapid].label, "string");
        assert.equal(typeof pacingRules[PacingFast].label, "string");
        assert.equal(typeof pacingRules.standard.label, "string");
        assert.equal(typeof pacingRules.relaxed.label, "string");
        assert.equal(typeof pacingRules[PacingSlow].label, "string");
    });

    for (const [mode, low, high, avg] of cases) it(`${mode} 的 BoundsMs / AverageShotSeconds`, () => {
        deepEqual(BoundsMs(mode), [low, high]);
        equal(AverageShotSeconds(mode), avg);
        // 低于下限夹到下限，高于上限夹到上限（hint 秒数）。
        equal(ShotMs((low - 500) / 1000, "", mode, DialogueDense), low);
        equal(ShotMs((high + 2000) / 1000, "", mode, DialogueDense), high);
    });

    it("未知档按 rapid 默认（storyboard.go:130-134）", () => {
        deepEqual(BoundsMs("bogus"), [1500, 3000]);
        equal(AverageShotSeconds(""), 2.0);
    });

    it("dialogueRules 三档对齐（storyboard.go:251-255）", () => {
        deepEqual(dialogueRules[DialogueDense], { charsPerSecond: 4.5, lineSeconds: 3, maxRunes: 12, pauseMs: 300 });
        deepEqual(dialogueRules[DialogueStandard], { charsPerSecond: 4.5, lineSeconds: 4.5, maxRunes: 16, pauseMs: 500 });
        deepEqual(dialogueRules.sparse, { charsPerSecond: 4.5, lineSeconds: 7, maxRunes: 20, pauseMs: 500 });
    });
});

describe("ShotMs / SpokenMs / fitDialogue（storyboard.go:288-322）", () => {
    it("ShotMs 的 hint clamp 与默认值（对照 TestShotDurationFollowsDialogue / TestStoryboardRules）", () => {
        equal(ShotMs(3, "台词"), 3000); // 短台词不撑长到超过 hint
        equal(ShotMs(0, ""), DefaultShotMs); // hint<=0 用 3000
        equal(ShotMs(40, ""), 3000); // rapid 上限 3 秒
        equal(ShotMs(9, "", PacingFast, DialogueDense), 4000); // fast 上限 4 秒
        equal(ShotMs(0.9, "", PacingFast, DialogueDense), 1500); // fast 下限 1.5 秒
        equal(ShotMs(12, "", PacingSlow, DialogueDense), 10000); // slow 上限 10 秒
        equal(ShotMs(2, "", PacingSlow, DialogueDense), 3000); // slow 下限 3 秒
    });

    it("SpokenMs 按 rune 计字数、TrimSpace 后再算、先截断再加气口", () => {
        equal(SpokenMs("", dialogueRules[DialogueDense]), 0);
        equal(SpokenMs("  台词  ", dialogueRules[DialogueDense]), 744); // 2/4.5*1000=444 + 300
        equal(SpokenMs("话".repeat(90), dialogueRules[DialogueDense]), 20300); // 20000 + 300
        equal(SpokenMs("话".repeat(18), dialogueRules[DialogueStandard]), 4500); // 4000 + 500
        equal(SpokenMs("😀😀", dialogueRules[DialogueDense]), 744); // Array.from 按码点计
    });

    it("fitDialogue 台词撑长并受 60 秒绝对上限约束", () => {
        equal(fitDialogue(1000, "话".repeat(90), dialogueRules[DialogueDense]), 20300);
        equal(fitDialogue(1000, "话".repeat(400), dialogueRules[DialogueDense]),
            MaxStoryboardShotSeconds * 1000,
        );
        equal(fitDialogue(3000, "台词", dialogueRules[DialogueDense]), 3000); // 短台词不缩短 target
        // ShotMs 走同一条撑长路径（对照 TestShotDurationFollowsDialogue）。
        equal(ShotMs(0, "话".repeat(90)), 20300);
        equal(ShotMs(0, "话".repeat(400)), 60000);
    });

    it("ImportedShotMs 自由 1-60 秒且不按 pacing 夹（对照 TestImportedShotKeepsWrittenDuration）", () => {
        equal(ImportedShotMs(8, "", PacingFast, DialogueStandard), 8000);
        equal(ImportedShotMs(1, "话".repeat(18), PacingFast, DialogueStandard), 4500);
        equal(ImportedShotMs(0, ""), DefaultShotMs);
        equal(ImportedShotMs(90, ""), MaxStoryboardShotSeconds * 1000);
        equal(ImportedShotMs(0.4, "", PacingFast, DialogueStandard), 1000); // 下限 1 秒
    });
});

describe("DurationOptions / SnapVideoSeconds（timing.go:21-74）", () => {
    it("Bounds 取档位极值并夹到非负", () => {
        deepEqual(durationBounds(opts({ Values: [10, 5] })), [5, 10]);
        deepEqual(durationBounds(opts({ Min: -1, Max: 15 })), [0, 15]);
        deepEqual(durationBounds(opts()), [0, 0]);
    });

    it("SnapVideoSeconds 选择不短于镜头时长的最小档（对照 TestSnapVideoSeconds）", () => {
        equal(SnapVideoSeconds(4700, opts({ Values: [10, 5] })), 5);
        equal(SnapVideoSeconds(5100, opts({ Values: [5, 10] })), 10);
        equal(SnapVideoSeconds(3200, opts({ Min: 2, Max: 12, Step: 1 })), 4);
        equal(SnapVideoSeconds(20000, opts({ Values: [5, 10] })), 10); // 超过所有档取最长
        equal(SnapVideoSeconds(100, opts()), 5); // 无档位默认 5 秒
        equal(SnapVideoSeconds(7000, opts()), 10); // 无档位 >5 秒默认 10 秒
        equal(SnapVideoSeconds(0, opts({ Values: [10, 5] })), 5); // need 下限 1，仍取 5
    });
});

describe("NormalizeName / segmentTitle（timing.go:76-86, 209-227）", () => {
    it("NormalizeName 小写、去空白、去标点", () => {
        equal(NormalizeName(" 萧 炎· "), "萧炎");
        equal(NormalizeName("大厅（东）"), "大厅东");
        equal(NormalizeName("  ABC  "), "abc");
        equal(NormalizeName("") , "");
    });

    it("segmentTitle 段内最多 3 个场景名、去重、空段回退", () => {
        equal(segmentTitle(["大厅", " 大厅 ", "后山", "后山", "门口"]), "大厅 / 后山 / 门口");
        equal(segmentTitle(["a", "b", "c", "d"]), "a / b / c");
        equal(segmentTitle(["  ", ""]), "剧情段");
        equal(segmentTitle([]), "剧情段");
    });
});

describe("Normalized / TargetSeconds / segmentLimits（storyboard.go:86-213）", () => {
    it("Normalized 默认值：segmentSeconds=10,min=8,max=15,pacing=rapid,dialogue=dense", () => {
        const s = Normalized({});
        equal(s.SegmentMode, SegmentFixed);
        equal(s.SegmentSeconds, 10);
        equal(s.SegmentMinSeconds, 8);
        equal(s.SegmentMaxSeconds, 15);
        equal(s.Pacing, PacingRapid);
        equal(s.Dialogue, DialogueDense);
        equal(s.Transition, "auto");
        equal(s.TransitionMs, 150);
        equal(s.Performance, 7);
        equal(s.CameraMotion, 3);
    });

    it("Normalized 夹紧范围、纠正 min>max、非法档回退", () => {
        const s = Normalized({
            SegmentMode: "bogus",
            SegmentSeconds: 200,
            SegmentMinSeconds: 20,
            SegmentMaxSeconds: 8,
            Pacing: "weird",
            Dialogue: "x",
            Performance: 99,
            CameraMotion: -1,
        });
        equal(s.SegmentMode, SegmentFixed);
        equal(s.SegmentSeconds, 60);
        equal(s.SegmentMinSeconds, 8);
        equal(s.SegmentMaxSeconds, 20);
        equal(s.Pacing, PacingRapid);
        equal(s.Dialogue, DialogueDense);
        equal(s.Performance, 10);
        equal(s.CameraMotion, 3);
    });

    it("自定义对白参数只在 custom 档补齐并夹紧（storyboard.go:140-145）", () => {
        equal(Normalized({ Dialogue: "custom", SpeechRate: 99 }).SpeechRate, 8.0);
        equal(Normalized({ Dialogue: "custom", LineMaxRunes: 1 }).LineMaxRunes, 4);
        // 预设档下未填的保持未填（0）；填了但越界仍然夹紧（storyboard.go:167-176）。
        equal(Normalized({ Dialogue: DialogueDense, SpeechRate: 9 }).SpeechRate, 8.0);
        equal(Normalized({ Dialogue: DialogueDense }).SpeechRate, 0);
    });

    it("TargetSeconds：range 取中值、其它取上限（storyboard.go:96-102）", () => {
        equal(TargetSeconds(limits({ Mode: SegmentRange, MinMs: 8000, MaxMs: 15000 })), 11);
        equal(TargetSeconds(limits({ Mode: SegmentFixed, MinMs: 10000, MaxMs: 10000 })), 10);
        equal(TargetSeconds(limits({ Mode: SegmentAuto, MinMs: 5000, MaxMs: 10000 })), 10);
    });

    it("SegmentLimits 合成模型档位（对照 TestStoryboardRules）", () => {
        const upTo15 = opts({ Max: 15 });
        deepEqual(segmentLimits({ Pacing: PacingFast, Dialogue: DialogueDense, SegmentMode: SegmentFixed, SegmentSeconds: 10 }, upTo15),
            limits({ Mode: SegmentFixed, MinMs: 10000, MaxMs: 10000 }),
        );
        equal(segmentLimits({ SegmentMode: SegmentFixed, SegmentSeconds: 30 }, upTo15).MaxMs, 15000);
        deepEqual(segmentLimits({}, upTo15), limits({ Mode: SegmentFixed, MinMs: 10000, MaxMs: 10000 }));
        deepEqual(segmentLimits({ SegmentMode: SegmentRange, SegmentMinSeconds: 20, SegmentMaxSeconds: 8 }, upTo15),
            limits({ Mode: SegmentRange, MinMs: 8000, MaxMs: 15000 }),
        );
        const fiveToTen = opts({ Values: [10, 5] });
        deepEqual(segmentLimits({ SegmentMode: SegmentAuto }, fiveToTen),
            limits({ Mode: SegmentAuto, MinMs: 5000, MaxMs: 10000 }),
        );
        deepEqual(segmentLimits({ SegmentMode: SegmentFixed, SegmentSeconds: 4 }, fiveToTen),
            limits({ Mode: SegmentFixed, MinMs: 5000, MaxMs: 5000 }),
        );
        deepEqual(segmentLimits({ SegmentMode: SegmentRange, SegmentMinSeconds: 4, SegmentMaxSeconds: 8 }, opts({ Min: 6, Max: 30, Step: 1 })),
            limits({ Mode: SegmentRange, MinMs: 6000, MaxMs: 8000 }),
        );
        deepEqual(segmentLimits({ SegmentMode: SegmentRange, SegmentMinSeconds: 4, SegmentMaxSeconds: 4 }, opts({ Min: 5, Max: 30, Step: 1 })),
            limits({ Mode: SegmentRange, MinMs: 5000, MaxMs: 5000 }),
        );
    });
});

describe("SegmentShotsForVideo（timing.go:132-184）", () => {
    it("场景切换断开 + 满 9 镜断开 + 尾段合并（对照 TestSegmentShotsGroupsScenesIntoReviewableBlocks）", () => {
        const scenes = [
            "大厅", "大厅", "大厅", "大厅",
            "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山",
            "门口",
        ];
        const durations = scenes.map(() => 2000);
        const segments = SegmentShotsForVideo(scenes, durations, limits({ Mode: SegmentAuto }));
        let covered = 0;
        for (const seg of segments) {
            less(seg.End - seg.Start, MaxSegmentShots);
            equal(seg.Start, covered);
            covered = seg.End;
        }
        equal(covered, scenes.length);
        equal(segments[0].Title, "大厅");
        equal(segments[0].End, 4);
        const last = segments[segments.length - 1];
        greater(last.End - last.Start, MinSegmentShots);
        deepEqual(shape(segments), [
            [0, 4, "大厅"],
            [4, 13, "后山"],
            [13, 17, "后山 / 门口"],
        ]);
    });

    it("MaxMs 溢出断开、单镜超上限独占、fixed 按时长装箱、range 尾段借镜（对照 TestSegmentShotsForVideoRespectsModelLimit）", () => {
        const scenes = ["大殿", "大殿", "大殿", "大殿", "后山", "后山"];
        const durations = [5000, 5000, 5000, 5000, 4000, 4000];
        const auto = SegmentShotsForVideo(scenes, durations, limits({ Mode: SegmentAuto, MaxMs: 15000 }));
        deepEqual(shape(auto), [
            [0, 3, "大殿"],
            [3, 6, "大殿 / 后山"],
        ]);
        const long = SegmentShotsForVideo(["a", "a"], [20000, 3000], limits({ Mode: SegmentAuto, MaxMs: 15000 }));
        equal(long.length, 2);
        equal(long[0].End, 1);
        const fixed = SegmentShotsForVideo(
            scenes,
            durations,
            limits({ Mode: SegmentFixed, MinMs: 10000, MaxMs: 10000 }),
        );
        deepEqual(shape(fixed), [
            [0, 2, "大殿"],
            [2, 4, "大殿"],
            [4, 6, "后山"],
        ]);
        const ranged = SegmentShotsForVideo(
            scenes,
            durations,
            limits({ Mode: SegmentRange, MinMs: 12000, MaxMs: 20000 }),
        );
        deepEqual(shape(ranged), [
            [0, 3, "大殿"],
            [3, 6, "大殿 / 后山"],
        ]);
        const choppy = SegmentShotsForVideo(
            ["a", "b", "c", "d", "e", "f"],
            [4000, 4000, 4000, 4000, 4000, 4000],
            limits({ Mode: SegmentRange, MinMs: 12000, MaxMs: 20000 }),
        );
        deepEqual(shape(choppy), [
            [0, 3, "a / b / c"],
            [3, 6, "d / e / f"],
        ]);
    });

    it("尾段 rebalance：挪最少镜 / 不跌破前段下限 / 不超上限 / auto 模式补足（对照 TestSegmentShotsForVideoRebalancesShortTrailingSegment）", () => {
        const same = ["a", "a", "a", "a"];
        const balanced = SegmentShotsForVideo(
            same,
            [4000, 4000, 4000, 1000],
            limits({ Mode: SegmentRange, MinMs: 5000, MaxMs: 12000 }),
        );
        // 不突破 12 秒上限，挪一镜让尾段刚好达到 5 秒下限。
        deepEqual(shape(balanced), [[0, 2, "a"], [2, 4, "a"]]);
        const kept = SegmentShotsForVideo(
            same.slice(0, 3),
            [5000, 5000, 1000],
            limits({ Mode: SegmentRange, MinMs: 6000, MaxMs: 10000 }),
        );
        // 移动一镜会使上一段低于 6 秒，合并又会突破 10 秒。
        deepEqual(shape(kept), [[0, 2, "a"], [2, 3, "a"]]);
        const overflow = SegmentShotsForVideo(
            same,
            [5000, 5000, 9000, 2000],
            limits({ Mode: SegmentRange, MinMs: 3000, MaxMs: 10000 }),
        );
        // 9+2 超出上限，也不能挪走上一段唯一的一镜。
        deepEqual(shape(overflow), [[0, 2, "a"], [2, 3, "a"], [3, 4, "a"]]);
        const auto = SegmentShotsForVideo(
            ["a", "a", "b", "b"],
            [4000, 4000, 2000, 1000],
            limits({ Mode: SegmentAuto, MinMs: 4000, MaxMs: 10000 }),
        );
        // 短尾无法与整个前段合并；挪一镜形成 4 秒和 7 秒。
        deepEqual(shape(auto), [[0, 1, "a"], [1, 4, "a / b"]]);
    });

    it("短尾满足下限时不合并到超出用户设定上限的前段", () => {
        // 7+4>10 秒；尾段刚好 4 秒，因此不需要均衡且不能突破用户上限。
        const segments = SegmentShotsForVideo(
            ["大厅", "大厅", "大厅"],
            [3500, 3500, 4000],
            limits({ Mode: SegmentAuto, MinMs: 4000, MaxMs: 10000 }),
        );
        deepEqual(shape(segments), [[0, 2, "大厅"], [2, 3, "大厅"]]);
    });

    it("空输入 / 长度不一致返回空数组（Go 返回 nil）", () => {
        deepEqual(SegmentShotsForVideo([], [], limits()), []);
        deepEqual(SegmentShotsForVideo(["a"], [], limits()), []);
        deepEqual(SegmentShotsForVideo(["a"], [3000], limits()), [{ Start: 0, End: 1, Title: "a" }]);
    });
});
