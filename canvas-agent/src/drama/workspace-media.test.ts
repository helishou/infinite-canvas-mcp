import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import http from "node:http";
import {once} from "node:events";
import {fetchWorkspaceMedia} from "./workspace-media.js";

test("on-demand archive fetch verifies bytes, refuses overwrite, redirects, and mismatched versions",async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"canvas-media-cli-")),data=Buffer.from("archived bytes"),sha256=createHash("sha256").update(data).digest("hex");
    let mode="valid",requests=0;
    const server=http.createServer((req,res)=>{
        requests++;assert.equal(req.headers.authorization,"Bearer test");assert.equal(req.url,"/media/image%3Aportrait?reviewSha256="+sha256);
        if(mode==="redirect"){res.writeHead(302,{location:"/other"});res.end();return;}
        if(mode==="stale"){res.writeHead(409);res.end();return;}
        res.writeHead(200,{"content-type":"image/png"});res.end(mode==="corrupt"?"replacement bytes":data);
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(dir,{recursive:true,force:true});});
    const api={backendUrl:"http://127.0.0.1:"+(server.address() as any).port,backendToken:"test"};
    const out=path.join(dir,"portrait.png");
    assert.equal((await fetchWorkspaceMedia(api,"image:portrait",sha256,out)).bytes,data.length);
    assert.deepEqual(fs.readFileSync(out),data);
    await assert.rejects(()=>fetchWorkspaceMedia(api,"image:portrait",sha256,out),/already exists/);assert.equal(requests,1);
    for(const m of ["corrupt","stale","redirect"]){
        mode=m;const file=path.join(dir,m+".png");
        await assert.rejects(()=>fetchWorkspaceMedia(api,"image:portrait",sha256,file));
        assert.equal(fs.existsSync(file),false);
    }
    assert.deepEqual(fs.readdirSync(dir),["portrait.png"]);
});
