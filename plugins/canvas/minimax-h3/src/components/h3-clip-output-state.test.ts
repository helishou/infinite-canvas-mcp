import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { H3ClipCard } from "./H3ClipCard";

const require = createRequire(new URL("../../../../../web/package.json", import.meta.url));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const runtime = globalThis as unknown as { InfiniteCanvasRuntime?: unknown };
const previous = runtime.InfiniteCanvasRuntime;
runtime.InfiniteCanvasRuntime = { React };
after(() => { runtime.InfiniteCanvasRuntime = previous; });

test("H3 card and archive preview distinguish verified selection, unverified, history, missing and outdated", () => {
    for (const state of ["current", "unverified", "history_only", "archive_missing", "outdated", undefined]) {
        const ctx = { node: { id: "h3", metadata: {} }, mediaUrl: (key: string) => "/media/" + key,
            production: { clipOutputStates: { [JSON.stringify(["h3", "c"])]: state } } } as unknown as CanvasNodeContext;
        const segment = { id: "c", status: "success", resultStorageKey: "video:old" };
        const html = renderToStaticMarkup(React.createElement(H3ClipCard, { ctx, segment, segments: [segment], index: 0, fmt: String }));
        assert.ok(html.includes('data-output-state="' + (state ?? "unverified") + '"'));
        assert.equal(html.includes("is-success"), state === "current");
        assert.match(html, /<video\b/, "retained media stays available to review");
    }
});
