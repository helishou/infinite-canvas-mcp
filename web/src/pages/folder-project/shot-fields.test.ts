import test from "node:test";
import assert from "node:assert/strict";
import { folderShotField, patchFolderShotField } from "./shot-fields";
const shot={id:"s1",duration:4,visual:"visual",camera:{framing:"MS",movement:"pan",lens:"50mm"},characters:[],custom:3};
const scene={id:"scene",shots:[shot,{id:"s2",duration:3,characters:[],visual:"second"}],clips:[{id:"c",shotIds:["s1","s2"]}]};
test("visual form writes the exact native shot field and keeps unrelated source",()=>{
    assert.equal(folderShotField(shot,"framing").value,"MS");
    const modified=JSON.parse(patchFolderShotField(JSON.stringify(scene),"s1","movement","dolly")!);
    assert.deepEqual(modified,{...scene,shots:[{...shot,camera:{...shot.camera,movement:"dolly"}},scene.shots[1]]});
});
test("legacy fields remain editable without two simultaneous authorities; unsupported data is preserved",()=>{
    const legacy={id:"s",duration:4,framing:"CU"};
    assert.equal(folderShotField(legacy,"framing").value,"CU");
    assert.deepEqual(JSON.parse(patchFolderShotField(JSON.stringify({shots:[legacy]}),"s","framing","ECU")!).shots[0],{...legacy,framing:"ECU"});
    const invalid={shots:[{...legacy,camera:["a"]}]};
    assert.equal(patchFolderShotField(JSON.stringify(invalid),"s","framing","WS"),null);
    assert.equal(patchFolderShotField(JSON.stringify({shots:[shot,shot]}),"s1","visual","other"),null);
    assert.equal(patchFolderShotField(JSON.stringify(scene),"missing","visual","other"),null);
    assert.equal(patchFolderShotField("broken","s1","visual","other"),null);
});
