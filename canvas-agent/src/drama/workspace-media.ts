import fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import type {BackendClient} from "../runtime/backend-client.js";

/** Materialize only an explicitly requested, version-bound archived asset.
 * Stream large videos without retaining the body in memory; never follow a
 * remote URL from a project or overwrite a local file. */
export async function fetchWorkspaceMedia(api:Pick<BackendClient,"backendUrl"|"backendToken">,storageKey:string,sha256:string,output:string) {
    if(!storageKey||storageKey.length>512||/[\/\\\x00-\x1f]/.test(storageKey)||storageKey==="."||storageKey===".."||! /^[a-f0-9]{64}$/.test(sha256))throw new Error("Invalid archived media identity or SHA-256");
    const absolute=path.resolve(output),parent=path.dirname(absolute);
    if(fs.realpathSync(parent)!==parent)throw new Error("Output directory must not resolve through a symlink");
    if(fs.lstatSync(absolute,{throwIfNoEntry:false}))throw new Error("Output already exists");
    const base=new URL(api.backendUrl);
    if(!["http:","https:"].includes(base.protocol)||base.username||base.password)throw new Error("Invalid Backend endpoint");
    const url=new URL("/media/"+encodeURIComponent(storageKey),base);
    url.searchParams.set("reviewSha256",sha256);
    const response=await fetch(url,{headers:{authorization:"Bearer "+api.backendToken},redirect:"error",signal:AbortSignal.timeout(330_000)});
    if(!response.ok||!response.body)throw new Error("Archived media unavailable for the requested version (HTTP "+response.status+")");
    const mimeType=response.headers.get("content-type")||"";
    if(!/^(image|video)\//.test(mimeType)){await response.body.cancel();throw new Error("Expected archived image or video");}
    const temporary=path.join(parent,".canvas-download-"+randomUUID()+".tmp");
    const hash=createHash("sha256");let bytes=0;
    const meter=new Transform({transform(chunk,_encoding,callback){hash.update(chunk);bytes+=chunk.length;callback(null,chunk);}});
    try{
        await pipeline(Readable.fromWeb(response.body as any),meter,fs.createWriteStream(temporary,{flags:"wx",mode:0o600}));
        if(!bytes||hash.digest("hex")!==sha256)throw new Error("Downloaded bytes do not match the requested archived version");
        // Atomic no-overwrite publish. A concurrent writer cannot clobber an
        // existing file even if it appeared while streaming the media.
        fs.linkSync(temporary,absolute);
        return {storageKey,sha256,bytes,mimeType,file:absolute};
    }finally{fs.rmSync(temporary,{force:true});}
}
