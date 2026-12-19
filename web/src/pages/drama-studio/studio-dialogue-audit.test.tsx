import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StudioDialogueAudit } from "./studio-dialogue-audit";

test("dialogue review is offered only for a chosen archived clip and does not run on render", () => {
    const missing = renderToStaticMarkup(<StudioDialogueAudit episodeId="ep" />);
    assert.match(missing, /disabled=""/);
    const selected = renderToStaticMarkup(<StudioDialogueAudit episodeId="ep" clip={{ targetId: "Clip-2", storageKey: "video:chosen", label: "第 2 段" }} />);
    assert.doesNotMatch(selected, /disabled=""/);
    assert.match(selected, /对白复核/);
    assert.doesNotMatch(selected, /video:chosen/);
});
