import { test } from "node:test";
import assert from "node:assert/strict";
import { splitTargets } from "./studio-episode-split-targets";

test("split cuts resolve through current formal ordinals, not displayed or synthesized ID suffixes",()=>{
    const numbers={"SEG-third":1,"clip-old-9":2,"SEG-alpha":3,"SEG-X":4};
    assert.deepEqual(splitTargets(numbers,"1, 3"),["SEG-third","SEG-alpha"]);
    for(const invalid of ["4","0","2,1","2,2","1,","1.5","x","1,4"]){assert.throws(()=>splitTargets(numbers,invalid));}
    assert.throws(()=>splitTargets({a:1,b:1},"1"));
});
