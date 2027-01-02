import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { SegmentCoverImage } from "./studio-detail-panel";

const url = "/media/video:clip?token=fixture";

test("archived resolution displays without opening the video", () => {
    const html = renderToStaticMarkup(<SegmentCoverImage url={url} index={0} dimensions={{ width: 1920, height: 1080 }} />);
    assert.ok(html.includes("1920 × 1080"));
    assert.ok(html.includes("poster=1"));
    assert.ok(!html.includes("<video"));
});

test("legacy cards request a poster before probing the video, and distant cards defer both", () => {
    const near = renderToStaticMarkup(<SegmentCoverImage url={url} index={0} />);
    const far = renderToStaticMarkup(<SegmentCoverImage url={url} index={9} />);
    assert.ok(near.includes("poster=1"));
    assert.ok(!near.includes("<video"));
    assert.ok(!far.includes("poster=1"));
    assert.ok(!far.includes("<video"));
});
