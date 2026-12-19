import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { SegmentResolutionBadge } from "./studio-detail-panel";

// 段卡出片分辨率徽标（照 H3ClipCard 的 <video preload="metadata"> 路子读成片真实宽高）。
// SSR（renderToStaticMarkup）不跑 effect：useNearStudioList 返回 eager || visible，
// 故 index<3（eager）的卡 visible=true→渲染元数据探针；index>=3 的卡 visible=false→不预拉（等 IntersectionObserver）。
// 尺寸文本要等客户端 loadedmetadata 才有，SSR 下 size 恒为 null，故此处只断言探针渲染与懒加载门控，不断言具体宽高。

test("分辨率徽标：近景卡（eager）渲染 video 元数据探针，只预载 metadata、src 指向成片", () => {
    const html = renderToStaticMarkup(<SegmentResolutionBadge url="video:clip-ready-1" index={0} />);
    assert.ok(html.includes("data-studio-segment-resolution"), "徽标容器应存在");
    assert.ok(html.includes("<video"), "eager 卡应渲染 video 元数据探针");
    assert.ok(html.includes('preload="metadata"'), "探针应只预载元数据（不下载视频正文）");
    assert.ok(html.includes('src="video:clip-ready-1"'), "探针 src 应为该段成片地址");
});

test("分辨率徽标：远景卡（非 eager）在 SSR 初始态不预拉元数据（懒加载，等进视口再探）", () => {
    const html = renderToStaticMarkup(<SegmentResolutionBadge url="video:clip-later-9" index={9} />);
    assert.ok(html.includes("data-studio-segment-resolution"), "徽标容器应存在");
    assert.ok(!html.includes("<video"), "非 eager 卡 SSR 初始态不应预拉元数据");
});
