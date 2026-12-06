import assert from "node:assert/strict";
import test from "node:test";
import { h3VideoModelPatch, keepsPinnedVideoModel } from "./pipeline.js";

test("自动派发保留段上手选的模型：不与剧目默认值不同则不覆盖", () => {
    assert.equal(keepsPinnedVideoModel("engine-local::爱屋导演台·转标准H3流·单段", "engine-local::海螺H3-Fusion4步"), true);
    assert.equal(keepsPinnedVideoModel("engine-local::海螺H3-Fusion4步", "engine-local::海螺H3-Fusion4步"), false, "和默认值相同不需要跳过");
    assert.equal(keepsPinnedVideoModel("", "engine-local::海螺H3-Fusion4步"), false, "没有手选模型时照常补默认值");
    assert.equal(keepsPinnedVideoModel("   ", "x"), false);
});

test("模型 patch 仍是 Clip 保存值：开关打开并写入 selectedVideoModel", () => {
    const patch = h3VideoModelPatch("engine-local::爱屋导演台·转标准H3流·单段", undefined, undefined);
    assert.ok(patch);
    assert.equal(patch!.selectedVideoModel, "engine-local::爱屋导演台·转标准H3流·单段");
    assert.equal(patch!.selectedVideoModelEnabled, true);
    assert.equal(h3VideoModelPatch("", undefined, undefined), null, "空模型不产生 patch");
});
