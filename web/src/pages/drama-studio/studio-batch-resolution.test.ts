import assert from "node:assert/strict";
import { test } from "node:test";
import { batchResolutionParam } from "./studio-batch-resolution";

test("批选分辨率：空/非法档位返回 null，本次请求不带标准分辨率参数", () => {
    assert.equal(batchResolutionParam(""), null);
    assert.equal(batchResolutionParam("  "), null);
    assert.equal(batchResolutionParam("not-a-tier"), null);
});

test("批选分辨率：画布只传标准档位，不做 H3 像素换算", () => {
    assert.deepEqual(batchResolutionParam("1080p"), { resolution: "1080p" });
    assert.deepEqual(batchResolutionParam("720P"), { resolution: "720p" });
    const request = batchResolutionParam("480p") as Record<string, unknown>;
    assert.deepEqual(Object.keys(request), ["resolution"]);
});
