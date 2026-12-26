import assert from "node:assert/strict";
import test from "node:test";
import { readStudioAssetExtraction, selectAssetExtractionEpisode, selectAssetExtractionText } from "./studio-asset-extraction";

const input = { chapterTitle: "第一集", synopsis: "小叶在茶馆留下铜铃。" };

test("extracts from imported text before adaptation and prefers the saved adapted script", () => {
    assert.equal(selectAssetExtractionText({ sourceFormat: "script", sourceText: input.synopsis, synopsis: " ", fullPlot: "旧原文" }), input.synopsis);
    assert.equal(selectAssetExtractionText({ sourceFormat: "script", sourceText: input.synopsis, synopsis: "新版分场稿" }), "新版分场稿");
    assert.equal(selectAssetExtractionText({ fullPlot: "旧分集正文" }), "旧分集正文");
    assert.equal(selectAssetExtractionText({ sourceFormat: "novel", sourceText: input.synopsis, fullPlot: "剧情正文" }), "剧情正文");
    assert.equal(selectAssetExtractionText({ synopsis: " \n " }), "");
});

test("defaults to a sole or current episode without silently picking one from several", () => {
    const ep = { id: "one" }, next = { id: "two" };
    assert.equal(selectAssetExtractionEpisode([ep], "", ""), "one");
    assert.equal(selectAssetExtractionEpisode([ep, next], "", ""), "");
    assert.equal(selectAssetExtractionEpisode([ep, next], "", "two"), "two");
    assert.equal(selectAssetExtractionEpisode([ep, next], "one", "two"), "one");
});

test("distinguishes an explicit empty result from model failure, malformed response and blank output", async () => {
    assert.deepEqual(await readStudioAssetExtraction(async () => '{"characters":[],"props":[],"scenes":[]}', input), { assets: [], warning: undefined });
    await assert.rejects(readStudioAssetExtraction(async () => { throw new Error("文本模型超时"); }, input), /文本模型超时/);
    await assert.rejects(readStudioAssetExtraction(async () => '{"message":"not an asset list"}', input), /有效的设定清单/);
    await assert.rejects(readStudioAssetExtraction(async () => "  ", input), /返回了空内容/);
});

test("partial fallback retains the original model error and only uses real shot hints", async () => {
    const result = await readStudioAssetExtraction(async () => { throw new Error("文本模型超时"); }, { ...input, speakers: ["小叶"] });
    assert.equal(result.warning, "文本模型超时");
    assert.deepEqual(result.assets.map(({ name, kind }) => ({ name, kind })), [{ name: "小叶", kind: "character" }]);
});
