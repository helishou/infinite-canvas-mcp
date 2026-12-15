import assert from "node:assert/strict";
import test from "node:test";

import { PRERUN_TONE_LABEL, prerunBanner, prerunBlockedMessage, prerunCardId, prerunItemLabel, prerunTone } from "./studio-prerun.js";

test("prerunTone 只认后端三态，未知状态按失败显示", () => {
    assert.equal(prerunTone("ok"), "ok");
    assert.equal(prerunTone("warning"), "warning");
    assert.equal(prerunTone("error"), "error");
    assert.equal(prerunTone(undefined), "error");
    assert.equal(prerunTone("success"), "error");
    assert.equal(PRERUN_TONE_LABEL.ok, "通过");
    assert.equal(PRERUN_TONE_LABEL.warning, "提醒");
    assert.equal(PRERUN_TONE_LABEL.error, "失败");
});

test("prerunBanner 失败优先于提醒，全部通过才提示可生成", () => {
    assert.equal(prerunBanner(2, 3, 10).tone, "error");
    assert.match(prerunBanner(2, 3, 10).text, /2 个失败项/);
    assert.equal(prerunBanner(0, 1, 4).tone, "warning");
    assert.match(prerunBanner(0, 1, 4).text, /1 段有提醒/);
    assert.equal(prerunBanner(0, 0, 4).tone, "ok");
    assert.match(prerunBanner(0, 0, 4).text, /4 段待生成内容就绪/);
});

test("prerunBlockedMessage 带集段定位：逐条列出失败段、标题与绑定数", () => {
    const msg = prerunBlockedMessage("第4集", [
        { index: 1, segmentId: "clip-1", targetId: "SEG_2", clipId: "clip-1", title: "慕璃沉默不舍", referenceCount: 4, issues: ["已绑定 4 张参考图，但提示词没有 <Picture N> 标签，参考图不会进入视频"] },
        { index: 2, segmentId: "clip-2", targetId: "SEG_3", clipId: "clip-2", title: "第一击接触", referenceCount: 3, issues: ["已绑定 3 张参考图，但提示词没有 <Picture N> 标签，参考图不会进入视频"] },
    ]);
    assert.match(msg, /第4集/);
    assert.match(msg, /第 2 段「慕璃沉默不舍」/);
    assert.match(msg, /第 3 段「第一击接触」/);
    assert.match(msg, /已绑定 4 张参考图/);
    assert.match(msg, /已绑定 3 张参考图/);
    assert.match(msg, /失败 2 段/);
});

test("prerunItemLabel 无标题时只报段号；prerunCardId 优先 targetId", () => {
    assert.equal(prerunItemLabel({ index: 0 }), "第 1 段");
    assert.equal(prerunItemLabel({ index: 4, title: "高潮段" }), "第 5 段「高潮段」");
    assert.equal(prerunCardId({ index: 0, segmentId: "clip-x", targetId: "SEG_x", clipId: "clip-x" }), "SEG_x");
    assert.equal(prerunCardId({ index: 0, segmentId: "clip-x" }), "clip-x");
    assert.equal(prerunCardId({ index: 0 }), "");
});
