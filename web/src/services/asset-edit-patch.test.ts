import test from "node:test";
import assert from "node:assert/strict";
import { assetEditPatch } from "./asset-edit-patch";
test("form edits send only changed fields, not unrelated stale fields",()=>{
    assert.deepEqual(assetEditPatch({title:"old",data:{content:"old"},tags:["old"],folderId:"a"},
        {title:"new",data:{content:"old"},tags:["old"],folderId:"a",updatedAt:"time"}),
        {patch:{title:"new"},expectedFields:{title:"old"}});
    assert.deepEqual(assetEditPatch({folderId:"a",note:"old"},{folderId:null,note:undefined}),
        {patch:{folderId:null,note:null},expectedFields:{folderId:"a",note:"old"}});
    assert.deepEqual(assetEditPatch({data:{a:1,b:2}},{data:{b:2,a:1}}),{patch:{},expectedFields:{}});
});
