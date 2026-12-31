import fs from "node:fs";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {readFolderProject,hashFolderFile,type FolderProject} from "./folder-project.js";
import {folderClipInput,folderExecutionHash,folderTailBasisMatches,readFolderHistory} from "./folder-execution.js";
import {resolveFolderReferences,type FolderClipReferences} from "./folder-references.js";
import {folderSelectionVersion,withFolderLock,pendingFolderJournals} from "./folder-transactions.js";

const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).refine(s=>! /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s));
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const operation=z.string().uuid();
const dimension=z.enum(["visual","audio"]);
const decision=z.enum(["acceptable","needs_repair","uncertain"]);
const receiptSchema=z.object({
    version:z.literal(1),kind:z.literal("manual-quality-review"),operationId:operation,
    projectId:id,episodeId:id,clipId:id,basis:hex,selectionVersion:hex,
    selected:z.object({file:z.string(),sha256:hex,takeId:operation.optional()}).strict(),
    currentInputHash:hex.nullable(),frozenInputHash:hex.nullable(),tailBasis:hex.nullable(),
    dimension,decision,note:z.string().max(4096),createdAt:z.string(),
}).strict();
const requestSchema=z.object({episodeId:id,clipId:id,basis:hex,dimension,decision,note:z.string().trim().max(4096),operationId:operation}).strict();
export type FolderQualityReviewReceipt=z.infer<typeof receiptSchema>;
export type FolderQualityReviewRequest=z.infer<typeof requestSchema>;
type ReviewState="not_checked"|"manual_observed"|"needs_repair"|"uncertain"|"stale";
type ReviewDimension={state:ReviewState;receipt?:FolderQualityReviewReceipt};
export type FolderQualityReviewRow={
    clipId:string;
    selection?:FolderQualityReviewReceipt["selected"];
    basis?:string;
    selectionVersion?:string;
    archiveState:"missing"|"verified_bytes"|"insufficient";
    inputState:"current"|"outdated"|"unverified";
    /** Portable execution receipts are not independently authenticated engine evidence. */
    provenance:"portable_execution_receipt"|"unverified"|"none";
    currentInputHash:string|null;
    frozenInputHash:string|null;
    tailBasis:string|null;
    visual:ReviewDimension;
    audio:ReviewDimension;
    issues:string[];
};
function reviewDir(root:string,episodeId:string,clipId:string,create=false){
    id.parse(episodeId);id.parse(clipId);
    let current=path.resolve(root);
    for(const [i,part] of ["",".canvas","history",episodeId,clipId,"quality-reviews"].entries()){
        if(part)current=path.join(current,part);
        let st=fs.lstatSync(current,{throwIfNoEntry:false});
        if(!st&&create&&i>=3){
            try{fs.mkdirSync(current,{mode:0o700});syncDir(path.dirname(current));}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
            st=fs.lstatSync(current,{throwIfNoEntry:false});
        }
        if(!st)return undefined;
        if(!st.isDirectory()||st.isSymbolicLink())throw Error("Unsafe quality review history directory");
    }
    return current;
}
function syncDir(dir:string){
    if(process.platform==="win32")return;
    const fd=fs.openSync(dir,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function readReceipts(project:FolderProject,episodeId:string,clipId:string):FolderQualityReviewReceipt[]{
    const dir=reviewDir(project.root,episodeId,clipId);
    if(!dir)return [];
    const entries:FolderQualityReviewReceipt[]=[];
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
        const match=/^review-([a-f0-9-]{36})\.json$/.exec(entry.name);
        if(!match)continue;
        if(!entry.isFile()||entry.isSymbolicLink())throw Error("Unsafe quality review receipt");
        const row=receiptSchema.parse(JSON.parse(fs.readFileSync(path.join(dir,entry.name),"utf8")));
        if(row.operationId!==match[1]||row.projectId!==project.project.id||row.episodeId!==episodeId||row.clipId!==clipId||
            !Number.isFinite(Date.parse(row.createdAt)))throw Error("Quality review receipt identity mismatch");
        const expected=reviewBasis(project.project.id,episodeId,clipId,row.selectionVersion,row.selected,row.currentInputHash,row.frozenInputHash,row.tailBasis);
        if(expected!==row.basis)throw Error("Quality review receipt basis mismatch");
        entries.push(row);
    }
    return entries.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||b.operationId.localeCompare(a.operationId));
}
function reviewBasis(projectId:string,episodeId:string,clipId:string,selectionVersion:string,selected:FolderQualityReviewReceipt["selected"],currentInputHash:string|null,frozenInputHash:string|null,tailBasis:string|null){
    return folderExecutionHash({kind:"manual-quality-review",projectId,episodeId,clipId,selectionVersion,selected,currentInputHash,frozenInputHash,tailBasis});
}
function dimensionResult(receipts:FolderQualityReviewReceipt[],which:"visual"|"audio",basis?:string):ReviewDimension{
    const rows=receipts.filter(row=>row.dimension===which);
    const current=rows.find(row=>row.basis===basis);
    if(!current)return rows.length?{state:"stale",receipt:rows[0]}:{state:"not_checked"};
    return {state:current.decision==="acceptable"?"manual_observed":current.decision,receipt:current};
}
function tailReviewBasis(project:FolderProject,episodeId:string,clipId:string,resolved:readonly FolderClipReferences[],seen=new Set<string>()):string|null{
    const ep=project.episodes[episodeId],incoming=ep.boundaries?.filter(b=>b.to===clipId&&b.tailFrame)??[];
    if(!incoming.length)return null;
    if(seen.has(clipId))return folderExecutionHash(["cycle",clipId]);
    seen.add(clipId);
    return folderExecutionHash(incoming.map(b=>{
        let selectionVersion:string|null=null,current:string|null=null;
        try{selectionVersion=folderSelectionVersion(project,episodeId,b.from);current=folderExecutionHash(folderClipInput(project,episodeId,b.from,resolved));}catch{/* unavailable predecessor */}
        return {boundary:b,selectionVersion,current,tail:tailReviewBasis(project,episodeId,b.from,resolved,seen)};
    }));
}
function qualityRow(project:FolderProject,episodeId:string,clipId:string,resolved:readonly FolderClipReferences[],rehash=false):FolderQualityReviewRow{
    const ep=project.episodes[episodeId],selected=ep.selections[clipId],issues:string[]=[];
    let currentInputHash:string|null=null,frozenInputHash:string|null=null;
    const tailBasis=tailReviewBasis(project,episodeId,clipId,resolved);
    let inputState:FolderQualityReviewRow["inputState"]="unverified",archiveState:FolderQualityReviewRow["archiveState"]=selected?"insufficient":"missing",provenance:FolderQualityReviewRow["provenance"]=selected?"unverified":"none";
    let selection:FolderQualityReviewReceipt["selected"]|undefined,basis:string|undefined,selectionVersion:string|undefined;
    const receipts=readReceipts(project,episodeId,clipId);
    try{currentInputHash=folderExecutionHash(folderClipInput(project,episodeId,clipId,resolved));}catch{issues.push("Current formal Clip input cannot be compiled");}
    if(selected){
        const actual=rehash?hashFolderFile(project.root,selected.file):project.inputHashes[selected.file];
        if(!actual||selected.sha256&&selected.sha256!==actual)issues.push("Selected archive digest does not match");
        else{
            // Measured bytes, not a playback/codec or generation-attestation claim.
            archiveState="verified_bytes";selection={file:selected.file,sha256:actual,...(selected.takeId?{takeId:selected.takeId}:{})};
            const history=readFolderHistory(project,episodeId,clipId);
            const take=selected.takeId?history.takes.find(t=>t.id===selected.takeId&&t.file===selected.file&&t.sha256===actual):undefined;
            const attempt=take?.source==="execution"&&history.attempts.find(a=>a.id===take.attemptId&&a.inputHash===take.inputHash);
            if(take&&attempt){
                const expected=[...attempt.input.clip.references.map(r=>r.sha256),...(attempt.input.tailFrame?[attempt.input.tailFrame.artifactSha256]:[])];
                if(folderExecutionHash(expected)===folderExecutionHash(take.actualReferences?.map(r=>r.sha256))&&(!attempt.input.tailFrame||take.actualReferences?.at(-1)?.slot==="first_frame")){
                    provenance="portable_execution_receipt";frozenInputHash=attempt.inputHash;
                    inputState=currentInputHash===folderExecutionHash(attempt.input.clip)&&folderTailBasisMatches(project,attempt.input,resolved)?"current":"outdated";
                }else issues.push("Actual reference evidence differs from frozen request");
            }else{
                if(take?.legacy?.inputOutdated===true||take?.legacy?.folderBasis&&take.legacy.folderBasis!==currentInputHash)inputState="outdated";
                issues.push("No exact authenticated generation evidence; manual review covers the selected bytes only");
            }
            if(selected.takeId&&!take){archiveState="insufficient";issues.push("Selected Take identity or archive evidence is unavailable");}
            if(!selected.sha256)issues.push("Selection did not record a digest; current bytes measured only");
            // Even local archived media may be observed, but the receipt
            // explicitly has no frozen generation hash in that case.
            if(archiveState==="verified_bytes"&&currentInputHash){
                selectionVersion=folderSelectionVersion(project,episodeId,clipId);
                basis=reviewBasis(project.project.id,episodeId,clipId,selectionVersion,selection,currentInputHash,frozenInputHash,tailBasis);
            }
        }
    }
    return {clipId,selection,basis,selectionVersion,archiveState,inputState,provenance,currentInputHash,frozenInputHash,tailBasis,
        visual:dimensionResult(receipts,"visual",basis),audio:dimensionResult(receipts,"audio",basis),issues};
}
export function listFolderQualityReviews(root:string,episodeId:string){
    id.parse(episodeId);
    const project=readFolderProject(root),ep=project.episodes[episodeId];
    if(!ep)throw Error("Unknown folder episode");
    const resolved=resolveFolderReferences(project);
    return {episodeId,projectId:project.project.id,rows:ep.scenes.flatMap(sceneId=>ep.sceneRecords[sceneId].clips.map(clip=>qualityRow(project,episodeId,clip.id,resolved))),mediaSubmitted:false as const,automatedReview:false as const};
}
export function recordFolderQualityReview(root:string,input:FolderQualityReviewRequest){
    const r=requestSchema.parse(input);
    return withFolderLock(root,"quality-review:"+r.operationId,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists; resume before review");
        const project=readFolderProject(root),ep=project.episodes[r.episodeId];
        if(!ep||!Object.hasOwn(ep.prompts,r.clipId))throw Error("Unknown folder Clip");
        const row=qualityRow(project,r.episodeId,r.clipId,resolveFolderReferences(project),true);
        if(!row.basis||row.basis!==r.basis||!row.selection||!row.selectionVersion)throw Error("Quality review basis changed; inspect the selected media again");
        const previous=readReceipts(project,r.episodeId,r.clipId).find(x=>x.operationId===r.operationId);
        const body={version:1 as const,kind:"manual-quality-review" as const,projectId:project.project.id,...r,
            selectionVersion:row.selectionVersion,selected:row.selection,currentInputHash:row.currentInputHash,frozenInputHash:row.frozenInputHash,tailBasis:row.tailBasis};
        if(previous){
            const {createdAt,...old}=previous;
            if(folderExecutionHash(old)!==folderExecutionHash(body))throw Error("Quality review operation ID already used");
            return {receipt:previous,status:"already-recorded" as const,mediaSubmitted:false as const};
        }
        const receipt=receiptSchema.parse({...body,createdAt:new Date().toISOString()});
        const dir=reviewDir(root,r.episodeId,r.clipId,true)!;
        const temp=path.join(dir,"."+randomUUID()+".tmp"),target=path.join(dir,"review-"+r.operationId+".json"),fd=fs.openSync(temp,"wx",0o600);
        try{
            try{fs.writeFileSync(fd,JSON.stringify(receipt,null,2)+"\n");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            fs.linkSync(temp,target);syncDir(dir);
        }finally{fs.unlinkSync(temp);}
        return {receipt,status:"recorded" as const,mediaSubmitted:false as const};
    });
}
