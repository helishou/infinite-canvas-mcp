import {test} from "node:test";
import assert from "node:assert/strict";
import {studioEditorVisibleSegments} from "./studio-editor-filter";
test("input-change filter keeps stale playable selections but excludes empty and current outputs",()=>{
    const cards=[{id:"current",videoInputOutdated:false,videoUrl:"video:1"},{id:"old",videoInputOutdated:true,videoUrl:"video:2"},{id:"missing",videoInputOutdated:true,videoUrl:""}];
    assert.deepEqual(studioEditorVisibleSegments(cards,"outdated").map(c=>c.id),["old"]);
    assert.equal(studioEditorVisibleSegments(cards,"all"),cards);
});
