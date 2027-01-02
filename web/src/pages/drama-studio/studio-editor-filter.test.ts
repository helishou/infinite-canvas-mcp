import {test} from "node:test";
import assert from "node:assert/strict";
import {studioEditorNeighbors, studioEditorVisibleSegments} from "./studio-editor-filter";
test("input-change filter keeps stale playable selections but excludes empty and current outputs",()=>{
    const cards=[{id:"current",videoInputOutdated:false,videoUrl:"video:1"},{id:"old",videoInputOutdated:true,videoUrl:"video:2"},{id:"missing",videoInputOutdated:true,videoUrl:""}];
    assert.deepEqual(studioEditorVisibleSegments(cards,"outdated").map(c=>c.id),["old"]);
    assert.equal(studioEditorVisibleSegments(cards,"all"),cards);
});

test("editor navigation stays in filtered list while retaining formal indices",()=>{
    const cards=Array.from({length:7},(_,index)=>({id:"S"+(index+1),index}));
    const visible=[cards[1],cards[4],cards[6]];
    assert.deepEqual(studioEditorNeighbors(visible,cards[1]),{previous:undefined,next:cards[4]});
    assert.deepEqual(studioEditorNeighbors(visible,cards[4]),{previous:cards[1],next:cards[6]});
    assert.deepEqual(studioEditorNeighbors(visible,cards[6]),{previous:cards[4],next:undefined});
    assert.deepEqual(studioEditorNeighbors([cards[4]],cards[4]),{previous:undefined,next:undefined});
    assert.deepEqual(studioEditorNeighbors([],cards[4]),{previous:undefined,next:undefined});
});
test("filter refresh preserves current editor and skips cards that no longer match",()=>{
    const cards=Array.from({length:6},(_,index)=>({id:"S"+(index+1),index}));
    const visible=[cards[1],cards[5]];
    assert.deepEqual(studioEditorNeighbors(visible,cards[3]),{previous:cards[1],next:cards[5]});
    assert.deepEqual(studioEditorNeighbors(visible,cards[0]),{previous:undefined,next:cards[1]});
    assert.deepEqual(studioEditorNeighbors(visible,undefined),{previous:undefined,next:undefined});
});
