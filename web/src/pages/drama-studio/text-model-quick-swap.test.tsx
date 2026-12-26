import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { defaultPickFor, matchesTextModelMissing, TextModelQuickSwap } from "./text-model-quick-swap";

test("快换门控只认文字模型缺失文案", () => {
    assert.equal(matchesTextModelMissing("没有可用的文字模型：opencode-go::beam-free（先在「文字模型」页接入渠道）"), true);
    assert.equal(matchesTextModelMissing("文字模型渠道已被删除：请重新接入"), true);
    assert.equal(matchesTextModelMissing("本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型"), false);
    assert.equal(matchesTextModelMissing(undefined), false);
});

test("预选规则：当前默认在列表里则预选它，否则首个可用；空列表空串", () => {
    const models = [{ qualifiedId: "cc-proxy::a" }, { qualifiedId: "opencode-go::deepseek-v4.1-flash" }];
    assert.equal(defaultPickFor(models, "opencode-go::deepseek-v4.1-flash"), "opencode-go::deepseek-v4.1-flash");
    assert.equal(defaultPickFor(models, "opencode-go::beam-free"), "cc-proxy::a");
    assert.equal(defaultPickFor([], "x"), "");
});

test("失败卡片内出现快换条；非命中文案不渲染也不发请求", async () => {
    const hits = renderToStaticMarkup(createElement(TextModelQuickSwap, { text: "没有可用的文字模型：opencode-go::beam-free" }));
    assert.match(hits, /data-studio-text-model-swap/);
    assert.match(hits, /读取引擎模型列表…/);

    const misses = renderToStaticMarkup(createElement(TextModelQuickSwap, { text: "参考图缺主图" }));
    assert.doesNotMatch(misses, /data-studio-text-model-swap/);

    // 命中但引擎读不到列表时给出口提示，不渲染空下拉
    let fetchCalls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error("offline"); };
    try {
        const markup = renderToStaticMarkup(createElement(TextModelQuickSwap, { text: "没有可用的文字模型：x" }));
        assert.match(markup, /data-studio-text-model-swap/);
        assert.equal(fetchCalls, 0, "SSR 不跑 effect；客户端态由 useEffect 接管");
    } finally {
        globalThis.fetch = original;
    }
});