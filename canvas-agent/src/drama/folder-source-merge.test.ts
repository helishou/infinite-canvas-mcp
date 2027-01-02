import test from "node:test";
import assert from "node:assert/strict";
import {mergeFolderSource} from "./folder-source-merge.js";
const j=(v:unknown)=>JSON.stringify(v);
test("independent fields and independent existing shot edits merge by stable identity",()=>{
    const b={title:"base",shots:[{id:"s1",visual:"old"},{id:"s2",visual:"old"}]};
    const l=structuredClone(b),r=structuredClone(b);
    l.shots[0].visual="local";r.shots[1].visual="remote";r.title="new";
    const merged=mergeFolderSource("scene.json",j(b),j(l),j(r));
    assert.deepEqual(merged.conflicts,[]);
    assert.deepEqual(JSON.parse(merged.text!),{title:"new",shots:[{id:"s1",visual:"local"},{id:"s2",visual:"remote"}]});
});
test("same field and delete/edit preserve both alternatives",()=>{
    const b={shots:[{id:"a",visual:"old"},{id:"b"}]};
    const l={shots:[{id:"a",visual:"local"},{id:"b"}]},r={shots:[{id:"a",visual:"remote"},{id:"b"}]};
    assert.equal(mergeFolderSource("scene.json",j(b),j(l),j(r)).conflicts[0].path,"$/shots/@a/visual");
    assert.ok(mergeFolderSource("scene.json",j(b),j(l),j({shots:[{id:"b"}]})).conflicts.length);
    assert.equal(mergeFolderSource("script.md","base","local","remote").text,undefined);
});
test("nonoverlapping independent scene row edits with one insertion preserve order",()=>{
    const b=[{id:"a",text:"old"}],l=[{id:"x"},{id:"a",text:"old"}],r=[{id:"a",text:"remote"}];
    assert.deepEqual(JSON.parse(mergeFolderSource("scene.json",j(b),j(l),j(r)).text!),[{id:"x"},{id:"a",text:"remote"}]);
    assert.ok(mergeFolderSource("scene.json",j(b),j(l),j([{id:"y"},...b])).conflicts.length);
});

test("first independent canvas layout drags merge without dropping either node",()=>{
    const base={id:"ep",scenes:["scene"]};
    const local={...base,canvasLayout:{version:1,positions:{a:{x:5,y:6}}}};
    const remote={...base,canvasLayout:{version:1,positions:{b:{x:8,y:9}}}};
    const next=mergeFolderSource("episode.json",JSON.stringify(base),JSON.stringify(local),JSON.stringify(remote));
    assert.equal(next.conflicts.length,0);
    assert.deepEqual(JSON.parse(next.text!).canvasLayout,{version:1,positions:{a:{x:5,y:6},b:{x:8,y:9}}});
});
