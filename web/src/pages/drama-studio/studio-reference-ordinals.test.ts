import assert from "node:assert/strict";
import test from "node:test";
import { assignReferenceOrdinals, referenceMediaTypeOf, referenceOrdinalOfLabel } from "./studio-reference-ordinals";

test("非图片引用不占 Picture 号，图片编号保持唯一（实测两个参考图 2 的段）", () => {
    const refs = [
        { id: "a", label: "智能生成", storageKey: "image:1" },
        { id: "b", label: "clip.mp4", storageKey: "video:2" },
        { id: "c", label: "智能生成", storageKey: "image:3" },
    ];
    const result = assignReferenceOrdinals(refs, { a: 2, c: 3 });
    assert.deepEqual(result.map(r => r.media), ["image", "video", "image"]);
    assert.deepEqual(result.map(r => r.ordinal), [2, 0, 3], "视频不能拿图片号");
});

test("没有编译条目也没有 label 编号的图片顺延到最大号 +1，不撞已有号", () => {
    const refs = [
        { id: "scene", label: "<Picture 1>", storageKey: "image:1" },
        { id: "prop", label: "桂花酒与白瓷杯", storageKey: "image:2" },
        { id: "char", label: "<Picture 2>", storageKey: "image:3" },
    ];
    const result = assignReferenceOrdinals(refs, { scene: 1, char: 2 });
    assert.deepEqual(result.map(r => r.ordinal), [1, 3, 2], "道具补到 3，不能和角色撞 2");
    assert.equal(new Set(result.map(r => r.ordinal).filter(n => n > 0)).size, 3, "图片编号必须唯一");
});

test("没有编译视图时退回 label 编号；label 编号重复就顺延", () => {
    const refs = [{ id: "a", label: "<Picture 1>", storageKey: "image:1" }, { id: "b", label: "<Picture 1>", storageKey: "image:2" }];
    const result = assignReferenceOrdinals(refs, null);
    assert.deepEqual(result.map(r => r.ordinal), [1, 2]);
});

test("媒体类型从 storageKey/后缀识别，音频不占号", () => {
    assert.equal(referenceMediaTypeOf({ storageKey: "audio:1" }), "audio");
    assert.equal(referenceMediaTypeOf({ url: "https://x/y.wav" }), "audio");
    assert.equal(referenceMediaTypeOf({ label: "clip.MP4" }), "video");
    assert.equal(referenceMediaTypeOf({ storageKey: "image:abc" }), "image");
    assert.equal(referenceOrdinalOfLabel("<Picture 12>"), 12);
    assert.equal(referenceOrdinalOfLabel("桂花酒与白瓷杯"), 0);
});
