import assert from "node:assert/strict";
import test from "node:test";
import { defaultStudioSelection, studioWorkspaceSelection } from "./studio-query-navigation";

const params = (data: string) => new URLSearchParams(data);
test("initial defaults fill only missing selections without erasing the active tab or workspace", () => {
    const current = params("dramaId=D&studioTab=assets&workspace=shots&theme=dark");
    const next = defaultStudioSelection(current,"D","D","E");
    assert.deepEqual(Object.fromEntries(next!),{dramaId:"D",studioTab:"assets",workspace:"shots",theme:"dark",episodeId:"E"});
    assert.equal(current.has("episodeId"), false);
    assert.equal(defaultStudioSelection(next!,"D","D","old"),null);
});
test("an owner change invalidates the old episode and target; a stale read cannot overwrite a newer project", () => {
    const newer = params("dramaId=New&studioTab=settings&episodeId=E2");
    assert.equal(defaultStudioSelection(newer,"Old","Old","E1"),null);
    const old = params("dramaId=gone&episodeId=E0&target=asset:123&runId=run&studioTab=assets");
    assert.deepEqual(Object.fromEntries(defaultStudioSelection(old,"gone","D","E")!),{dramaId:"D",studioTab:"assets",episodeId:"E"});
});
test("missing owner can be resolved without changing a selected view, and no results is a no-op", () => {
    assert.equal(defaultStudioSelection(params("studioTab=inbox"),null,null),null);
    assert.deepEqual(Object.fromEntries(defaultStudioSelection(params("studioTab=inbox"),null,"D")!),{studioTab:"inbox",dramaId:"D"});
});

test("rapid episode switch followed by workspace navigation retains newest episode and clears stale shot",()=>{
    const latest=params("dramaId=D&episodeId=ep0&workspace=shots&studioFilter=outdated&theme=dark");
    const next=studioWorkspaceSelection(latest,"D","ep2","story",{kind:"shot",id:"old"});
    assert.deepEqual(Object.fromEntries(next!),{dramaId:"D",episodeId:"ep0",workspace:"story",theme:"dark"});
    assert.equal(studioWorkspaceSelection(params("dramaId=other&episodeId=ep0"),"D","ep2","story"),null);
    const same=studioWorkspaceSelection(latest,"D","ep0","shots",{kind:"shot",id:"new"});
    assert.equal(same?.get("target"),"shot:new");
});
