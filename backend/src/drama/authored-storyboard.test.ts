import assert from "node:assert/strict";
import test from "node:test";
import { readAuthoredStoryboard } from "./authored-storyboard.js";

test("共用上章时只核对所选章节，超过 120 字的台词可以拆镜但不可漏句或换序", () => {
    const long = "课堂上老师让大家把每个例子和原文对照。".repeat(7);
    const chapters = [{ id: "a", body: "老师：“昨天讲过的内容。”" },
        { id: "b", body: `老师：“${long}还有问题吗？”学生说“没有。”老师：“还有问题吗？”` }];
    const make = (lines: string[]) => ({ chapterId: "b", synopsis: "课堂", demand: "问答",
        scenes: [{ sceneName: "教室", beats: lines.map(dialogue => ({
            title: "提问", speaker: dialogue === "没有。" ? "学生" : "老师", dialogue, seconds: 9,
            character_ids: [], prop_ids: [], camera: "侧拍", action: "看着对方", shotSize: "MS", videoPrompt: "目光交接",
        })) }] });
    const lines = [...long.match(/[^。]+。/gu)!, "还有问题吗？", "没有。", "还有问题吗？"];
    assert.equal(readAuthoredStoryboard(make(lines), chapters).source, chapters[1].body);
    assert.throws(() => readAuthoredStoryboard(make(lines.slice(1)), chapters), /漏掉原文/);
    assert.throws(() => readAuthoredStoryboard(make(lines.slice(0, -1)), chapters), /漏掉原文/);
    assert.throws(() => readAuthoredStoryboard(make(["昨天讲过的内容。", ...lines]), chapters), /原文顺序/);
    assert.throws(() => readAuthoredStoryboard(make(lines), chapters.slice(0, 1)), /已绑定/);
});
