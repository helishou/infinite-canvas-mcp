import assert from "node:assert/strict";
import test from "node:test";
import { h3VideoModelPatch } from "./pipeline.js";

test("视频模型写回 Clip 的 patch：启用开关、保留既有手选标记、带上参考图上限", () => {
    const patch = h3VideoModelPatch("engine-local::文武双全视频模型", 8, ["aspectRatio"]);
    assert.deepEqual(patch, {
        selectedVideoModelEnabled: true,
        selectedVideoModel: "engine-local::文武双全视频模型",
        referenceLimit: 8,
        h3ParameterOverrides: ["aspectRatio", "selectedVideoModel", "selectedVideoModelEnabled"],
    });
});

test("空模型不产出 patch（不动 Clip，沿用 Clip 自己的保存值）", () => {
    assert.equal(h3VideoModelPatch("   ", 8, undefined), null);
    assert.equal(h3VideoModelPatch("", 0, []), null);
});

test("没有参考图上限与既有覆盖时，patch 不夹带多余字段", () => {
    assert.deepEqual(h3VideoModelPatch("m", undefined, undefined), {
        selectedVideoModelEnabled: true,
        selectedVideoModel: "m",
        h3ParameterOverrides: ["selectedVideoModel", "selectedVideoModelEnabled"],
    });
});

test("explicit zero clears a saved reference limit; omission leaves it alone", () => {
    assert.equal(h3VideoModelPatch("m", 0, ["referenceLimit"])?.referenceLimit, 0);
    assert.equal(Object.hasOwn(h3VideoModelPatch("m", undefined, ["referenceLimit"])!, "referenceLimit"), false);
});
