import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {clipPromptBasis} from "./episode-checkout.js";
import type {BackendDatabase} from "../db.js";

test("workspace prompt baseline changes if an archived reference is replaced without altering its catalog, key or size",t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"checkout-archive-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const filePath=path.join(dir,"reference.png"),storageKey="image:reference";
    const data=Buffer.from("original");
    fs.writeFileSync(filePath,data);
    const sha256=createHash("sha256").update(data).digest("hex");
    const db={getMediaFile:()=>({storageKey,filePath,sha256,mimeType:"image/png",bytes:data.length})} as unknown as Pick<BackendDatabase,"getMediaFile">;
    const source={segments:[{id:"s",shot_ids:["shot"]}],shots:[{id:"shot"}]};
    const project={id:"canvas",nodes:[]};
    const clip={id:"clip",prompt:"original",referenceBindings:[{id:"ref",assetId:"ref",storageKey,role:"scene",usage:"reference",mediaType:"image",enabled:true,label:"Room",tags:[]}]};
    const read=()=>clipPromptBasis(source,"s",project,"node",clip,db);
    const before=read();assert.equal(before.references[0].sha256,sha256);
    fs.writeFileSync(filePath,"replaced");
    const after=read();assert.equal(after.references[0].sha256,null);
    assert.notEqual(before.basis,after.basis);
    fs.writeFileSync(filePath,data);
    assert.equal(read().basis,before.basis);
});
