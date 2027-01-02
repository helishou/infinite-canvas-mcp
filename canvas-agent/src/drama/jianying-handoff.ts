import fs from "node:fs";
import path from "node:path";
import {createHash, randomUUID} from "node:crypto";
import {Readable,Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import type {BackendClient} from "../runtime/backend-client.js";

type HandoffApi = Pick<BackendClient,"backendUrl"|"backendToken"|"get"|"post">;
export type HandoffInput = {
    episodeId:string; preview?:boolean; history?:boolean; compareFile?:string; baselineId?:string;
    zipFile?:string; outFile?:string; revision?:string; allowIncomplete?:boolean; allowStale?:boolean; captions?:boolean;
    includeStoryboard?:boolean; includeReviewReport?:boolean; includeFinalPreview?:boolean;
};

function validateOutput(file:string, allowDirectory=false) {
    const absolute=path.resolve(file), parent=path.dirname(absolute);
    if(fs.realpathSync(parent)!==parent)throw new Error("Output directory must not resolve through a symlink");
    if(fs.lstatSync(absolute,{throwIfNoEntry:false}))throw new Error("Output already exists");
    if(absolute.toLowerCase().endsWith(".zip"))return {absolute,parent,createDirectory:undefined as string|undefined};
    if(!allowDirectory)throw new Error("Handoff output must be a ZIP file");
    return {absolute:path.join(absolute,"delivery.zip"),parent:absolute,createDirectory:absolute};
}

/** A streamed response can fail after a successful HTTP status. Reject a
 * missing local header or end-of-central-directory before publishing. */
function verifyZipEnvelope(file:string, bytes:number) {
    if(bytes<22)throw new Error("Incomplete ZIP response: missing end record");
    const fd=fs.openSync(file,"r");
    try{
        const start=Buffer.alloc(4);
        if(fs.readSync(fd,start,0,4,0)!==4||!(start.readUInt32LE()===0x04034b50||start.readUInt32LE()===0x06054b50))
            throw new Error("Invalid ZIP response");
        const tail=Buffer.alloc(Math.min(bytes,65535+22)), offset=bytes-tail.length;
        if(fs.readSync(fd,tail,0,tail.length,offset)!==tail.length)throw new Error("Incomplete ZIP response");
        for(let i=tail.length-22;i>=0;i--){
            if(tail.readUInt32LE(i)!==0x06054b50||i+22+tail.readUInt16LE(i+20)!==tail.length)continue;
            const directorySize=tail.readUInt32LE(i+12), directoryOffset=tail.readUInt32LE(i+16);
            if(directorySize!==0xffffffff&&directoryOffset!==0xffffffff&&directorySize+directoryOffset!==offset+i)break;
            return;
        }
        throw new Error("Incomplete ZIP response: missing or invalid end record");
    }finally{fs.closeSync(fd);}
}

async function downloadHandoff(api:HandoffApi, endpoint:string, body:Record<string,unknown>, output:ReturnType<typeof validateOutput>) {
    const base=new URL(api.backendUrl);
    if(!["http:","https:"].includes(base.protocol)||base.username||base.password)throw new Error("Invalid Backend endpoint");
    const url=new URL(endpoint,base);
    const response=await fetch(url,{method:"POST",headers:{authorization:"Bearer "+api.backendToken,
        "content-type":"application/json"},body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(330_000)});
    if(!response.ok||!response.body) {
        let detail="";
        if((response.headers.get("content-type")||"").startsWith("application/json")){
            const data=await response.json().catch(()=>null) as {code?:string;error?:string}|null;
            detail=[data?.code,data?.error].filter(Boolean).join(": ");
        }else await response.body?.cancel();
        throw new Error("Handoff failed (HTTP "+response.status+")"+(detail?": "+detail:""));
    }
    if((response.headers.get("content-type")||"").split(";")[0].trim().toLowerCase()!=="application/zip"){
        await response.body.cancel();throw new Error("Expected a ZIP delivery, not a JSON or web page response");
    }
    const temporary=path.join(output.parent,".canvas-handoff-"+randomUUID()+".tmp");
    const sha=createHash("sha256");let bytes=0;
    const meter=new Transform({transform(chunk,_encoding,callback){sha.update(chunk);bytes+=chunk.length;callback(null,chunk);}});
    try{
        await pipeline(Readable.fromWeb(response.body as any),meter,fs.createWriteStream(temporary,{flags:"wx",mode:0o600}));
        const declared=response.headers.get("content-length");
        if(declared!==null&&/^\d+$/.test(declared)&&Number(declared)!==bytes)throw new Error("Incomplete ZIP response: byte length differs");
        verifyZipEnvelope(temporary,bytes);
        // Atomic publication, never overwrite an existing user's archive, even
        // if a second process created one while this delivery was streaming.
        fs.linkSync(temporary,output.absolute);
        return {ok:true,file:output.absolute,bytes,sha256:sha.digest("hex"),deliveryId:response.headers.get("x-delivery-id")??undefined};
    }finally{fs.rmSync(temporary,{force:true});}
}

/** No local subtitle/selection computation: full, preview, historical and
 * incremental deliveries all call the same authenticated Backend plan. */
export async function episodeHandoff(api:HandoffApi,input:HandoffInput) {
    if(!input.episodeId||input.episodeId==="."||input.episodeId==="..")throw new Error("Missing or invalid episode");
    const actions=[input.preview,input.history,Boolean(input.zipFile),Boolean(input.outFile)].filter(Boolean).length;
    if(actions!==1)throw new Error("Choose exactly one of --preview, --history, --zip FILE or --out FILE|DIR");
    if(input.compareFile&&input.baselineId)throw new Error("Use only one of --compare FILE and --baseline ID");
    const incremental=Boolean(input.compareFile||input.baselineId);
    if(input.outFile&&!incremental)throw new Error("--out requires --compare FILE or --baseline ID");
    if(input.zipFile&&incremental)throw new Error("For incremental delivery use --out FILE|DIR");
    if(input.history&&(incremental||input.revision||input.allowIncomplete||input.allowStale||input.captions===false||
        input.includeStoryboard||input.includeReviewReport||input.includeFinalPreview))
        throw new Error("--history only accepts the episode");
    const endpoint="/drama/episodes/"+encodeURIComponent(input.episodeId)+"/production/jianying";
    if(input.history)return api.get(endpoint+"/deliveries");
    const baseline=input.compareFile?JSON.parse(fs.readFileSync(input.compareFile,"utf8")):undefined;
    if(input.compareFile&&(!baseline||typeof baseline!=="object"||Array.isArray(baseline)))
        throw new Error("Invalid delivery manifest file");
    const options={
        captions:input.captions!==false,allowIncomplete:input.allowIncomplete===true,allowStale:input.allowStale===true,
        ...(input.includeStoryboard?{includeStoryboard:true}:{}),
        ...(input.includeReviewReport?{includeReviewReport:true}:{}),
        ...(input.includeFinalPreview?{includeFinalPreview:true}:{}),
        ...(baseline?{baseline}:{}), ...(input.baselineId?{baselineId:input.baselineId}:{}),
    };
    if(input.preview){
        if(input.revision)throw new Error("--preview does not accept --revision");
        return api.post(endpoint+"/delivery-preview",{...options,mode:incremental?"incremental":"zip"});
    }
    if(!input.revision||!/^[a-f0-9]{64}$/.test(input.revision))throw new Error("Export requires --revision from a reviewed handoff preview");
    const output=validateOutput(input.zipFile??input.outFile!,incremental);
    // Read the current preflight revision (the old export protocol still
    // requires it), but never replace the user's reviewed delivery revision
    // with a newer hash. The server rechecks the supplied binding again.
    const preview=await api.post<{ok:boolean;revision:string;preflightRevision?:string}>(endpoint+"/delivery-preview",
        {...options,mode:incremental?"incremental":"zip"});
    if(!preview?.ok||preview.revision!==input.revision)throw new Error("Delivery plan changed; run --preview again and review its current revision");
    if(!incremental&&typeof preview.preflightRevision!=="string")throw new Error("Backend did not provide the checked preflight revision");
    // --out may name a new directory. Reserve only that directory, then
    // export the same ZIP inside it; never extract an untrusted ZIP or touch
    // existing contents. Remove only our empty directory on failure.
    const directory=output.createDirectory;
    let owned:fs.Stats|undefined;
    if(directory){fs.mkdirSync(directory);owned=fs.lstatSync(directory);}
    try{
        return await downloadHandoff(api,endpoint+(incremental?"/delivery-incremental":"/export"),
            {...options,deliveryRevision:input.revision,...(!incremental?{revision:preview.preflightRevision}:{})},output);
    }catch(error){
        if(directory&&owned){
            try{
                const current=fs.lstatSync(directory,{throwIfNoEntry:false});
                if(current?.isDirectory()&&!current.isSymbolicLink()&&current.dev===owned.dev&&current.ino===owned.ino)
                    fs.rmdirSync(directory);
            }catch{/* not ours or no longer empty: preserve */}
        }
        throw error;
    }
}


/** Folder and SQLite delivery use the same checked atomic download path. */
export async function folderHandoff(api:HandoffApi,sessionId:string,input:{episodeId:string;preview?:boolean;zipFile?:string;revision?:string;allowHistorical?:boolean}){
    if(!input.episodeId||!sessionId||Boolean(input.preview)===Boolean(input.zipFile))throw Error("Choose exactly one of --preview or --zip FILE");
    const base="/folder-projects/"+encodeURIComponent(sessionId)+"/delivery-";
    if(input.preview){
        if(input.revision||input.allowHistorical)throw Error("Preview does not accept export flags");
        return api.post(base+"preview",{episodeId:input.episodeId});
    }
    if(!input.revision||!/^[a-f0-9]{64}$/.test(input.revision))throw Error("Export requires --revision from a reviewed folder delivery preview");
    const output=validateOutput(input.zipFile!);
    return downloadHandoff(api,base+"export",{episodeId:input.episodeId,revision:input.revision,allowHistorical:input.allowHistorical===true},output);
}
