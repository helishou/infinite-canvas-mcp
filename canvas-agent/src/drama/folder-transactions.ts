import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash, randomUUID} from "node:crypto";
import {folderAssetRelativePath,folderAssetSchema,folderSceneSchema,folderEpisodeSchema,folderProjectSchema,hashFolderFile, readFolderProject, resolveFolderPath, type FolderProject} from "./folder-project.js";
import {folderIdPathRegExp,isFolderId} from "./folder-id.js";
import {EPISODE_SOURCE_CHARS,MAX_CHAPTERS_PER_EPISODE,groupChaptersIntoEpisodes,episodeTitleForGroup} from "./chapter-episodes.js";
import {recordFolderEditSnapshot,listFolderEditSnapshots} from "./folder-edit-history.js";
import {canonicalProduction} from "./production-canonical.js";
import {resolveFolderReferences,validateFolderReferences} from "./folder-references.js";
import {folderExecutionHash,readFolderHistory} from "./folder-execution.js";
import {assertFolderInputLocks,assertFolderEpisodeArchives} from "./folder-input-lock.js";

export type FolderFileChange = {path:string;beforeSha256:string;after:string};
export type FolderEditPlan = {
    version:1;
    inputs:Record<string,string>;
    changes:FolderFileChange[];
    id:string;
    readPaths?:string[];
};
export type FolderApplyResult = {
    planId:string;
    status:"applied"|"already-applied"|"no-changes";
    writes:number;
    mediaSubmitted:false;
};

const sha = (data:string|Buffer)=>createHash("sha256").update(data).digest("hex");
const hex=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const safePart=(part:string)=>!!part&&part!=="."&&part!==".."&&!/[<>:"/\\|?*\u0000-\u001f]/.test(part)&&!/[. ]$/.test(part)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
const safeRelative=(value:unknown):value is string=>typeof value==="string"&&value.split("/").every(safePart);
const assetSourcePath=folderIdPathRegExp("assets/(characters|scenes|props)/{id}/asset\\.json");
const episodeSourcePath=folderIdPathRegExp("episodes/{id}/(episode\\.json|script\\.md|selections\\.json|(scenes/{id}\\.json)|(prompts/{id}\\.md))");
const newPromptPath=folderIdPathRegExp("episodes/{id}/prompts/{id}\\.md");

// Only the source text consumed by the current folder format is editable here.
// In particular, neither media nor a historical receipt can be replaced via a plan.
export const isEditableFolderSource=(relative:string)=>relative==="project.json"||
    (relative.startsWith("story/")&&relative.toLowerCase().endsWith(".md")&&safeRelative(relative))||
    assetSourcePath.test(relative)||
    episodeSourcePath.test(relative);

export class FolderEditConflict extends Error {
    constructor(public readonly paths:string[]) {
        super("Folder inputs changed; preview again: "+paths.join(", "));
        this.name="FolderEditConflict";
    }
}

type PlanChange = Omit<FolderFileChange,"beforeSha256"> & {beforeSha256?:string};
function canonicalInputs(inputs:Readonly<Record<string,string>>) {
    if(!inputs||typeof inputs!=="object"||Array.isArray(inputs))throw new Error("Invalid folder input hashes");
    const entries=Object.entries(inputs).sort(([a],[b])=>a<b?-1:a>b?1:0);
    const copy:Record<string,string>=Object.create(null);
    const seen=new Set<string>();
    for(const [file,value] of entries){
        if(!safeRelative(file)||!hex(value)||seen.has(file.toLowerCase()))throw new Error("Invalid or duplicate folder input path: "+file);
        copy[file]=value;seen.add(file.toLowerCase());
    }
    if(!Object.hasOwn(copy,"project.json"))throw new Error("Missing project manifest basis");
    return copy;
}

/** Build the immutable plan from the bytes actually observed at preview time.
 * The content ID detects accidental changes to the reviewed plan; it is not
 * an authorization token. The caller must constrain the requested operation. */
export function buildFolderEditPlan(inputs:Readonly<Record<string,string>>,changes:readonly PlanChange[],scope?:{readPaths:readonly string[]}):FolderEditPlan {
    const snapshot=canonicalInputs(inputs);
    if(!Array.isArray(changes))throw new Error("Invalid folder changes");
    const seen=new Set<string>(),next:FolderFileChange[]=[];
    for(const change of changes){
        if(!change||!safeRelative(change.path)||!isEditableFolderSource(change.path)||seen.has(change.path)||
            !Object.hasOwn(snapshot,change.path)||typeof change.after!=="string"||
            Buffer.from(change.after,"utf8").toString("utf8")!==change.after)
            throw new Error("Invalid, duplicate, or noneditable source file: "+change?.path);
        seen.add(change.path);
        const beforeSha256=snapshot[change.path];
        if(change.beforeSha256!==undefined&&change.beforeSha256!==beforeSha256)throw new Error("Change hash does not match preview: "+change.path);
        if(sha(change.after)!==beforeSha256)next.push({path:change.path,beforeSha256,after:change.after});
    }
    // Multi-file changes are committed through a recoverable journal below;
    // single-file plans keep the same direct atomic-rename path.
    const readPaths=scope&&[...new Set(["project.json",...scope.readPaths,...next.map(c=>c.path)])].sort();
    if(readPaths?.some(file=>!Object.hasOwn(snapshot,file)))throw Error("Scoped read path is absent from preview");
    const payload={version:1 as const,inputs:snapshot,changes:next,...(readPaths?{readPaths}:{})};
    return {...payload,id:sha(JSON.stringify(payload))};
}

function verifiedPlan(value:FolderEditPlan):FolderEditPlan {
    if(!value||value.version!==1||!hex(value.id)||!Array.isArray(value.changes)||
        value.changes.some(change=>!change||!hex(change.beforeSha256)))throw new Error("Invalid folder edit plan");
    const plan=buildFolderEditPlan(value.inputs,value.changes,value.readPaths===undefined?undefined:{readPaths:value.readPaths});
    if(plan.id!==value.id||plan.changes.length!==value.changes.length)throw new Error("Folder edit plan digest mismatch");
    return plan;
}

function mismatches(actual:Readonly<Record<string,string>>,expected:Readonly<Record<string,string>>,readPaths?:readonly string[]):string[] {
    return (readPaths??[...new Set([...Object.keys(actual),...Object.keys(expected)])]).filter(file=>
        !Object.hasOwn(actual,file)||!Object.hasOwn(expected,file)||actual[file]!==expected[file]
    ).sort();
}

function checkedTransactionDir(root:string):string {
    let current=path.resolve(root);
    for(const part of ["",".canvas","transactions"]){
        if(part)current=path.join(current,part);
        const stat=fs.lstatSync(current,{throwIfNoEntry:false});
        if(!stat||!stat.isDirectory()||stat.isSymbolicLink())throw new Error("Folder transactions directory must be initialized and must not contain symbolic links");
    }
    return current;
}

function fsyncDirectory(dir:string) {
    // Windows does not expose POSIX directory handles via node:fs. The file
    // itself is flushed before rename on every platform; directory fsync is
    // performed on supporting platforms only.
    if(process.platform==="win32")return;
    const fd=fs.openSync(dir,fs.constants.O_RDONLY);
    try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}

export function withFolderLock<T>(root:string,planId:string,work:()=>T):T {
    const dir=checkedTransactionDir(root),lock=path.join(dir,"edit.lock");
    let fd:number;
    const deadline=Date.now()+15_000;
    let unidentifiedSince=0;
    for(;;){
        try{fd=fs.openSync(lock,"wx",0o600);break;}
        catch(error){
            const code=(error as NodeJS.ErrnoException).code;
            // Windows can return EPERM while another process closes/unlinks an
            // exclusively created lock. Retry only acquisition, never the edit;
            // an actual permission error, symlink or stale lock still fails closed.
            const sharingRace=process.platform==="win32"&&code==="EPERM";
            if(code!=="EEXIST"&&!sharingRace)throw error;
            let present:fs.Stats|undefined;
            try{present=fs.lstatSync(lock,{throwIfNoEntry:false});}
            catch(probeError){
                if(!sharingRace||(probeError as NodeJS.ErrnoException).code!=="EPERM")throw probeError;
                // A delete-pending file may also reject stat; treat that as
                // unidentified, with the same bounded wait and no deletion.
            }
            if(present&&(!present.isFile()||present.isSymbolicLink()))throw error;
            if(!present&&sharingRace){
                if(Date.now()>=deadline)throw error;
                if(!unidentifiedSince)unidentifiedSince=Date.now();
                if(Date.now()-unidentifiedSince>=1000)throw error;
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
                continue;
            }
            // Wait only for an identified cooperating writer, never break an
            // interrupted lock. The bounded wait is outside the critical section.
            let active=false;
            try{
                const owner=JSON.parse(fs.readFileSync(lock,"utf8"));
                if(owner.host===os.hostname()&&Number.isInteger(owner.pid)&&owner.pid>0){
                    try{process.kill(owner.pid,0);active=true;}catch(e){active=(e as NodeJS.ErrnoException).code==="EPERM";}
                }
            }catch{/* lock may still be being written; retry briefly below */}
            if(!fs.existsSync(lock)){unidentifiedSince=0;continue;}
            if(active)unidentifiedSince=0;
            else if(!unidentifiedSince)unidentifiedSince=Date.now();
            if(Date.now()>=deadline||unidentifiedSince&&Date.now()-unidentifiedSince>=1000)throw new Error("Folder edit is locked by another writer or interrupted session (.canvas/transactions/edit.lock). Verify the writer has stopped before removing a stale lock.");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
        }
    }
    const owned=fs.fstatSync(fd);
    try{
        try{
            fs.writeFileSync(fd,JSON.stringify({planId,pid:process.pid,host:os.hostname(),nonce:randomUUID()})+"\n");
            fs.fsyncSync(fd);
        }finally{fs.closeSync(fd);}
        return work();
    }finally{
        // Do not remove a replaced lock, even if a non-cooperating tool
        // changed it while this command was running.
        const current=fs.lstatSync(lock,{throwIfNoEntry:false});
        if(current&&current.isFile()&&!current.isSymbolicLink()&&current.dev===owned.dev&&current.ino===owned.ino)fs.unlinkSync(lock);
    }
}

function replaceFolderSource(root:string,change:FolderFileChange) {
    const destination=resolveFolderPath(root,change.path);
    const dir=path.dirname(destination),stat=fs.lstatSync(destination);
    const temp=path.join(dir,"."+path.basename(destination)+"."+randomUUID()+".tmp");
    let created=false;
    try{
        const fd=fs.openSync(temp,"wx",stat.mode&0o777);
        created=true;
        try{
            fs.writeFileSync(fd,change.after,"utf8");
            fs.fsyncSync(fd);
        }finally{fs.closeSync(fd);}
        // A normal editor does not honor our cooperative lock. Recheck the
        // target just before rename. Node offers no portable cross-platform
        // atomic compare-and-swap-by-content for an arbitrary editor.
        if(hashFolderFile(root,change.path)!==change.beforeSha256)throw new FolderEditConflict([change.path]);
        if(resolveFolderPath(root,change.path)!==destination)throw new FolderEditConflict([change.path]);
        fs.renameSync(temp,destination);
        created=false;
        fsyncDirectory(dir);
    }finally{
        if(created)fs.unlinkSync(temp);
    }
}

type FolderJournal = {
    version:1; planId:string; projectId:string;
    changes:Array<{path:string;beforeSha256:string;afterSha256:string}>;
    completed:string[]; createdAt:string;
};
type FolderReceipt = {
    version:1; planId:string; projectId:string; status:"applied"|"already-applied"|"no-changes";
    writes:number; postHashes:Record<string,string>; completedAt:string; mediaSubmitted:false; readPaths?:string[];
};
function writeAtomicFile(dir:string,name:string,content:string) {
    const target=path.join(dir,name),temp=path.join(dir,"."+name+"."+randomUUID()+".tmp");
    let created=false;
    try{
        const fd=fs.openSync(temp,"wx",0o600);created=true;
        try{fs.writeFileSync(fd,content,"utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        fs.renameSync(temp,target);created=false;fsyncDirectory(dir);
    }finally{if(created)fs.unlinkSync(temp);}
}
function journalPath(root:string,planId:string) {
    if(!hex(planId))throw new Error("Invalid folder journal ID");
    return path.join(checkedTransactionDir(root),"journal-"+planId+".json");
}
function readJournal(root:string,planId:string):FolderJournal|null {
    const file=journalPath(root,planId),stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw Error("Unsafe transaction journal");
    const value=JSON.parse(fs.readFileSync(file,"utf8"));
    if(value?.version!==1||value.planId!==planId||!Array.isArray(value.changes)||!Array.isArray(value.completed))throw new Error("Invalid folder transaction journal");
    return value;
}
export function pendingFolderJournals(root:string) {
    const dir=checkedTransactionDir(root);
    return fs.readdirSync(dir).filter(name=>/^journal-[a-f0-9]{64}\.json$/.test(name)).map(name=>name.slice(8,-5));
}
/** A caller-supplied receipt must never alias an authored source, archive,
 * or an unrelated user's file. Reject links at every parent component and
 * only replace an existing receipt for the same plan. */
function checkedReceiptPath(root:string,receiptFile:string,planId:string){
    const file=path.resolve(receiptFile),dir=path.dirname(file);
    const relative=path.relative(path.resolve(root),file);
    if(!relative.startsWith(".."+path.sep)&&relative!==".."&&!path.isAbsolute(relative)&&file!==path.join(checkedTransactionDir(root),"receipt-"+planId+".json"))
        throw Error("Receipt path must not target a project source or archive");
    for(let ancestor=dir;;ancestor=path.dirname(ancestor)){
        const stat=fs.lstatSync(ancestor);
        if(!stat.isDirectory()||stat.isSymbolicLink())throw Error("Unsafe receipt directory");
        if(path.dirname(ancestor)===ancestor)break;
    }
    const existing=fs.lstatSync(file,{throwIfNoEntry:false});
    if(existing){
        if(!existing.isFile()||existing.isSymbolicLink()||existing.nlink!==1)throw Error("Unsafe receipt file");
        let receipt:FolderReceipt;
        try{receipt=JSON.parse(fs.readFileSync(file,"utf8"));}catch{throw Error("Receipt path already contains unrelated data");}
        if(receipt.version!==1||receipt.planId!==planId||receipt.mediaSubmitted!==false)throw Error("Receipt path already contains unrelated data");
    }
    return file;
}
/** Use exact project hashes and a fully validated prospective file set. No
 * runtime/back-end dependency, no generation, no mutation of historical media.
 * Cooperating writers serialize their actual edits; uncooperative editors
 * must not edit the same project during the small hash-to-rename window.
 * Multi-file plans use a prepared journal with per-file backups so an
 * interrupted commit can be resumed or rejected without half-applied state. */
export function applyFolderEditPlan(root:string,input:FolderEditPlan,receiptFile?:string):FolderApplyResult {
    const plan=verifiedPlan(input);
    return withFolderLock(root,plan.id,()=>applyLockedFolderEditPlan(root,plan,receiptFile));
}

function applyLockedFolderEditPlan(root:string,plan:FolderEditPlan,receiptFile?:string,image?:{previousFile:string;previousSha256:string;file:string;sha256:string;commit:()=>void}):FolderApplyResult {
    const changes=plan.changes;
    if(receiptFile)receiptFile=checkedReceiptPath(root,receiptFile,plan.id);
    const afterHashes={...plan.inputs};
    for(const change of changes)afterHashes[change.path]=sha(change.after);
    const result=(status:FolderApplyResult["status"],writes=0,projectId=""):FolderApplyResult=>{
        const receipt:FolderReceipt={version:1,planId:plan.id,projectId,status,writes,postHashes:plan.readPaths?Object.fromEntries(plan.readPaths.map(file=>[file,afterHashes[file]])):afterHashes,completedAt:new Date().toISOString(),mediaSubmitted:false,...(plan.readPaths?{readPaths:plan.readPaths}:{})};
        if(receiptFile){const file=checkedReceiptPath(root,receiptFile,plan.id);writeAtomicFile(path.dirname(file),path.basename(file),JSON.stringify(receipt,null,2)+"\n");}
        return {planId:plan.id,status,writes,mediaSubmitted:false};
    };
    {
        const pending=pendingFolderJournals(root).filter(id=>id!==plan.id);
        if(pending.length)throw new Error("An unfinished folder transaction exists; resume or inspect journal "+pending[0]+" before editing");
    if(!changes.length){
        const stale=mismatches(readFolderProject(root).inputHashes,plan.inputs,plan.readPaths);
        if(stale.length)throw new FolderEditConflict(stale);
        return result("no-changes",0,readFolderProject(root).project.id);
    }
    const allDone=changes.every(change=>hashFolderFile(root,change.path)===afterHashes[change.path]);
    if(allDone&&!readJournal(root,plan.id)){
        const changed=mismatches(readFolderProject(root).inputHashes,afterHashes,plan.readPaths);
        if(changed.length)throw new FolderEditConflict(changed);
        return result("already-applied",0,readFolderProject(root).project.id);
    }
        const existing=readJournal(root,plan.id);
        const dir=checkedTransactionDir(root),journalFile=journalPath(root,plan.id);
        const backupDir=path.join(dir,"backup-"+plan.id);
        let journal:FolderJournal;
        if(existing){
            const current=readFolderProject(root,{ordinaryRecoveryId:plan.id});
            if(current.project.id!==existing.projectId)throw new Error("Folder transaction journal belongs to a different project");
            const expected=existing.changes.map(change=>change.path).sort();
            if(JSON.stringify(expected)!==JSON.stringify(changes.map(change=>change.path).sort()))throw new Error("Folder transaction journal does not match the reviewed plan");
            const currentExpected={...plan.inputs};
            for(const change of changes){
                const actual=current.inputHashes[change.path],after=sha(change.after);
                if(actual===after)currentExpected[change.path]=after;
                else if(actual!==change.beforeSha256||existing.completed.includes(change.path))throw new FolderEditConflict([change.path]);
            }
            const stale=mismatches(current.inputHashes,currentExpected,plan.readPaths);
            if(stale.length)throw new FolderEditConflict(stale);
            journal=existing;
        }else{
            // Validate the proposed poststate against all unchanged dependencies
            // before touching any file.
            const overrides:Record<string,string>={};
            for(const change of changes)overrides[change.path]=change.after;
            const prospective=readFolderProject(root,{textOverrides:overrides});
            const changed=mismatches(prospective.inputHashes,afterHashes,plan.readPaths);
            if(changed.length)throw new FolderEditConflict(changed);
            const current=readFolderProject(root,{includeSourceFiles:true});
            const stale=mismatches(current.inputHashes,plan.inputs,plan.readPaths);
            if(stale.length)throw new FolderEditConflict(stale);
            for(const change of changes){
                if(current.inputHashes[change.path]!==change.beforeSha256)throw new FolderEditConflict([change.path]);
            }
            // The previous image may disappear from the prospective input set.
            // Check each media dependency on the side where it is referenced.
            if(image&&current.inputHashes[image.previousFile]!==image.previousSha256)throw new FolderEditConflict([image.previousFile]);
            if(image&&prospective.inputHashes[image.file]!==image.sha256)throw new FolderEditConflict([image.file]);
            assertFolderEpisodeArchives(current,prospective);
            assertFolderInputLocks(current,prospective);
            recordFolderEditSnapshot(root,current,{kind:"before",operationId:plan.id});
            fs.mkdirSync(backupDir,{recursive:true,mode:0o700});
            for(const change of changes){
                const backup=path.join(backupDir,change.path.replaceAll("/","__"));
                const bytes=fs.readFileSync(resolveFolderPath(root,change.path));
                if(sha(bytes)!==change.beforeSha256)throw new FolderEditConflict([change.path]);
                fs.writeFileSync(backup,bytes,{mode:0o600});
            }
            journal={version:1,planId:plan.id,projectId:prospective.project.id,changes:changes.map(change=>({path:change.path,beforeSha256:change.beforeSha256,afterSha256:sha(change.after)})),completed:[],createdAt:new Date().toISOString()};
            writeAtomicFile(dir,path.basename(journalFile),JSON.stringify(journal,null,2)+"\n");
        }
        let writes=0;
        for(const change of changes){
            if(journal.completed.includes(change.path))continue;
            const currentHash=hashFolderFile(root,change.path);
            if(currentHash===sha(change.after)){journal.completed.push(change.path);continue;}
            if(currentHash!==change.beforeSha256)throw new FolderEditConflict([change.path]);
            replaceFolderSource(root,change);
            writes++;
            journal.completed.push(change.path);
            writeAtomicFile(dir,path.basename(journalFile),JSON.stringify(journal,null,2)+"\n");
        }
        const final=readFolderProject(root,{includeSourceFiles:true,ordinaryRecoveryId:plan.id});
        const finalHashes=mismatches(final.inputHashes,afterHashes,plan.readPaths);
        if(finalHashes.length)throw new FolderEditConflict(finalHashes);
        recordFolderEditSnapshot(root,final,{kind:"after",operationId:plan.id});
        image?.commit();
        fs.rmSync(journalFile,{force:true});
        fs.rmSync(backupDir,{recursive:true,force:true});
        return result(writes===0&&!existing?"already-applied":"applied",writes,journal.projectId);
    }
}

/** Verify a previously issued receipt against the live project and report
 * exact divergent files without editing anything. */
export function verifyFolderEditReceipt(root:string,receipt:unknown) {
    const value=receipt as FolderReceipt;
    if(!value||value.version!==1||!hex(value.planId)||!value.postHashes||typeof value.postHashes!=="object")throw new Error("Invalid folder edit receipt");
    const actual=readFolderProject(root).inputHashes;
    const diverged=mismatches(actual,value.postHashes,value.readPaths);
    return {planId:value.planId,ok:!diverged.length,diverged,mediaSubmitted:false as const};
}

// Convenience for a caller creating a preview from an explicit complete set
// of paths, rather than an already parsed project. Never use this to refresh
// a reviewed plan's stale basis.
export function createFolderEditPlan(root:string,inputPaths:readonly string[],changes:readonly PlanChange[]):FolderEditPlan {
    const hashes:Record<string,string>=Object.create(null);
    for(const file of inputPaths)hashes[file]=hashFolderFile(root,file);
    return buildFolderEditPlan(hashes,changes);
}
export {hashFolderFile};

/** Clip-level CAS token, independent of unrelated clips and JSON formatting.
 * Include the actual selected digest even for legacy entries lacking sha256. */
export function folderSelectionVersion(project:FolderProject,episodeId:string,clipId:string):string {
    const episode=project.episodes[episodeId];
    if(!episode||!Object.hasOwn(episode.prompts,clipId))throw Error("Selection target no longer exists");
    const selected=episode.selections[clipId];
    return sha(canonicalProduction([project.project.id,episodeId,clipId,selected??null,selected?project.inputHashes[selected.file]??null:null]));
}

export type FolderSelectionBasis = string | {selectionVersion:string;selectionHash?:string};
/** Durable successful adoption evidence prevents replay after a later
 * manual selection, including a crash before Backend receipt settlement. */
export function folderSelectionCommitted(root:string,episodeId:string,clipId:string,selection:{file:string;sha256:string;takeId?:string},basis:FolderSelectionBasis,expectedProjectId:string){
    const operationId=sha(canonicalProduction([expectedProjectId,episodeId,clipId,selection,basis]));
    return listFolderEditSnapshots(root).some(s=>s.kind==="after"&&s.operationId===operationId&&s.projectId===expectedProjectId);
}
export function selectFolderVideo(root:string,episodeId:string,clipId:string,selection:{file:string;sha256:string;takeId?:string},basis:FolderSelectionBasis,expectedProjectId:string,
    preservePrevious?:(project:FolderProject)=>unknown, validateCurrent?:(project:FolderProject)=>void){
    if(!hex(typeof basis==="string"?basis:basis.selectionVersion)||!hex(selection.sha256))throw Error("Invalid selection basis");
    const relative="episodes/"+episodeId+"/selections.json";
    if(!isEditableFolderSource(relative)||!/^media\/videos\//.test(selection.file))throw Error("Invalid selection target");
    const operationId=sha(canonicalProduction([expectedProjectId,episodeId,clipId,selection,basis]));
    return withFolderLock(root,"selection:"+clipId,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists; resume it before editing");
        const project=readFolderProject(root,{includeSourceFiles:true});
        if(project.project.id!==expectedProjectId||!Object.hasOwn(project.episodes,episodeId)||!Object.hasOwn(project.episodes[episodeId].prompts,clipId))throw Error("Selection target no longer exists");
        if(hashFolderFile(root,selection.file)!==selection.sha256)throw Error("Selected media changed");
        if(validateCurrent&&folderSelectionCommitted(root,episodeId,clipId,selection,basis,expectedProjectId))return {writes:0};
        validateCurrent?.(project);
        const old=project.episodes[episodeId].selections[clipId];
        if(old?.file===selection.file&&old.sha256===selection.sha256&&old.takeId===selection.takeId){
            const snapshots=listFolderEditSnapshots(root).filter(s=>s.operationId===operationId);
            if(snapshots.some(s=>s.kind==="before")&&!snapshots.some(s=>s.kind==="after")){
                recordFolderEditSnapshot(root,project,{kind:"after",operationId});
            }
            return {writes:0};
        }
        if(project.episodes[episodeId].archivedAt)throw Error("分集已归档，只读；请先取消归档："+episodeId);
        if(Object.values(project.episodes[episodeId].sceneRecords).some(scene=>scene.clips.some(clip=>clip.id===clipId&&clip.archived===true)))throw Error("段已归档，只读；请先取消归档："+clipId);
        const before=project.inputHashes[relative];
        if(typeof basis==="string"?before!==basis:folderSelectionVersion(project,episodeId,clipId)!==basis.selectionVersion)throw new FolderEditConflict([relative+"#"+clipId]);
        const next=JSON.stringify({...project.episodes[episodeId].selections,[clipId]:selection},null,2)+"\n";
        const prospective=readFolderProject(root,{textOverrides:{[relative]:next}});
        if(prospective.inputHashes[selection.file]!==selection.sha256)throw Error("Selected media changed");
        recordFolderEditSnapshot(root,project,{kind:"before",operationId});
        preservePrevious?.(project);
        replaceFolderSource(root,{path:relative,beforeSha256:before,after:next});
        const final=readFolderProject(root,{includeSourceFiles:true});
        recordFolderEditSnapshot(root,final,{kind:"after",operationId});
        return {writes:1};
    });
}

export type FolderEpisodeCreateRequest={
    episodeId:string;expectedManifestHash:string;title:string;
    sourceFormat:"novel"|"script"|"storyboard";sourceText:string;
    anchor?:{episodeId:string;position:"before"|"after"};
};

function stageFolderEpisode(root:string,episodeId:string,files:Record<string,string>) {
    const episodesDir=path.join(path.resolve(root),"episodes");
    const dirStat=fs.lstatSync(episodesDir);
    if(!dirStat.isDirectory()||dirStat.isSymbolicLink())throw Error("Unsafe episode directory");
    const dest=path.join(episodesDir,episodeId);
    const sameName=fs.readdirSync(episodesDir).find(name=>name.toLowerCase()===episodeId.toLowerCase());
    if(sameName&&sameName!==episodeId)throw new FolderEditConflict(["episodes/"+episodeId]);
    if(!sameName){
        // An incomplete stage is never part of the active manifest.
        const stage=fs.mkdtempSync(path.join(episodesDir,".episode-stage-"));
        fs.mkdirSync(path.join(stage,"scenes"));fs.mkdirSync(path.join(stage,"prompts"));
        for(const [name,value] of Object.entries(files)){
            if(!["episode.json","script.md","selections.json"].includes(name)&&!folderIdPathRegExp("(scenes/{id}\\.json|prompts/{id}\\.md)").test(name))throw Error("Unsafe staged episode path");
            const fd=fs.openSync(path.join(stage,name),"wx",0o600);
            try{fs.writeFileSync(fd,value,"utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        }
        fsyncDirectory(path.join(stage,"scenes"));fsyncDirectory(path.join(stage,"prompts"));fsyncDirectory(stage);
        if(fs.lstatSync(dest,{throwIfNoEntry:false}))throw new FolderEditConflict(["episodes/"+episodeId]);
        fs.renameSync(stage,dest);fsyncDirectory(episodesDir);
    }
    // A prior interrupted publication can only be resumed with the exact
    // authored bytes and request identity; never overwrite retired IDs.
    const stat=fs.lstatSync(dest);
    if(!stat.isDirectory()||stat.isSymbolicLink()||
        Object.entries(files).some(([name,value])=>hashFolderFile(root,"episodes/"+episodeId+"/"+name)!==sha(value))||
        ["scenes","prompts"].some(name=>{const dir=path.join(dest,name),entry=fs.lstatSync(dir,{throwIfNoEntry:false});return !entry||!entry.isDirectory()||entry.isSymbolicLink()||canonicalProduction(fs.readdirSync(dir).sort())!==canonicalProduction(Object.keys(files).filter(f=>f.startsWith(name+"/")).map(f=>f.slice(name.length+1)).sort());})||
        fs.readdirSync(dest).some(name=>!Object.hasOwn(files,name)&&!["scenes","prompts"].includes(name)))
        throw new FolderEditConflict(["episodes/"+episodeId]);
}

/** Stage only the new episode; publishing the project manifest is the sole
 * visibility boundary. The stable request ID permits exact replay after an
 * interrupted publish without accessing or changing any existing episode. */
export function createFolderEpisode(root:string,expectedProjectId:string,request:FolderEpisodeCreateRequest){
    const {episodeId,expectedManifestHash,sourceFormat,sourceText,anchor}=request,title=request.title.trim();
    if(!isFolderId(episodeId)||!hex(expectedManifestHash)||!title||!["novel","script","storyboard"].includes(sourceFormat)||
        typeof sourceText!=="string"||Buffer.from(sourceText,"utf8").toString("utf8")!==sourceText||
        Array.from(sourceText).filter(c=>!/\s/.test(c)).length>EPISODE_SOURCE_CHARS||
        anchor&&(!isFolderId(anchor.episodeId)||!["before","after"].includes(anchor.position)))throw Error("Invalid episode creation input");
    const operationId=sha(canonicalProduction([expectedProjectId,request]));
    const encode=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
    const manifest=folderEpisodeSchema.parse({id:episodeId,title,scenes:[],sourceFormat,sourceText,creationOperationId:operationId});
    const files={"episode.json":encode(manifest),"script.md":"","selections.json":"{}\n"};
    return withFolderLock(root,operationId,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists");
        const before=readFolderProject(root,{includeSourceFiles:true});
        if(before.project.id!==expectedProjectId)throw Error("Project identity changed");
        if(before.project.retiredEpisodes?.some(row=>row.id===episodeId))throw new FolderEditConflict(["episodes/"+episodeId]);
        const existing=before.episodes[episodeId];
        if(existing){
            if(existing.creationOperationId!==operationId)throw new FolderEditConflict(["episodes/"+episodeId]);
            const history=listFolderEditSnapshots(root).filter(row=>row.operationId===operationId);
            if(!history.some(row=>row.kind==="after")&&history.some(row=>row.kind==="before"))
                recordFolderEditSnapshot(root,before,{kind:"after",operationId});
            return {episodeId,episodeNumber:before.project.episodes.indexOf(episodeId)+1,writes:0,mediaSubmitted:false as const};
        }
        if(before.inputHashes["project.json"]!==expectedManifestHash)throw new FolderEditConflict(["project.json"]);
        const order=[...before.project.episodes],index=anchor?order.indexOf(anchor.episodeId):order.length;
        if(index<0)throw new FolderEditConflict(["project.json"]);
        const at=index+(anchor?.position==="after"?1:0);
        order.splice(at,0,episodeId);
        const next=encode(folderProjectSchema.parse({...JSON.parse(before.sourceFiles!["project.json"]),episodes:order}));
        stageFolderEpisode(root,episodeId,files);
        if(listFolderEditSnapshots(root).some(row=>row.operationId===operationId&&row.kind==="after"))
            throw new FolderEditConflict(["episodes/"+episodeId]);
        const prospective=readFolderProject(root,{includeSourceFiles:true,textOverrides:{"project.json":next}});
        if(prospective.project.episodes.length!==order.length||!prospective.episodes[episodeId])throw Error("Episode staging invalid");
        recordFolderEditSnapshot(root,before,{kind:"before",operationId});
        replaceFolderSource(root,{path:"project.json",beforeSha256:expectedManifestHash,after:next});
        const final=readFolderProject(root,{includeSourceFiles:true});
        recordFolderEditSnapshot(root,final,{kind:"after",operationId});
        return {episodeId,episodeNumber:at+1,writes:1,mediaSubmitted:false as const};
    });
}

export type FolderEpisodeBatchCreateRequest={expectedManifestHash:string;chapters:Record<string,string>;perEpisode:number};

/** The Studio's empty-project "build episodes by original" action uses the
 * existing grouping rule and a single manifest publication. Original Markdown
 * stays authoritative and every episode records stable source chapter paths.
 * No model call or video task is involved. */
export function batchCreateFolderEpisodes(root:string,expectedProjectId:string,request:FolderEpisodeBatchCreateRequest){
    const {expectedManifestHash,chapters,perEpisode}=request;
    if(!hex(expectedManifestHash)||!Number.isInteger(perEpisode)||perEpisode<1||perEpisode>MAX_CHAPTERS_PER_EPISODE||
        Object.entries(chapters).some(([name,hash])=>!/^story\/chapters\/[0-9]+[^/]*\.md$/.test(name)||!safeRelative(name)||!hex(hash)))
        throw Error("Invalid batch chapter basis");
    const operationId=sha(canonicalProduction([expectedProjectId,request]));
    const encode=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
    return withFolderLock(root,operationId,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists");
        const before=readFolderProject(root,{includeSourceFiles:true});
        if(before.project.id!==expectedProjectId)throw Error("Project identity changed");
        const history=listFolderEditSnapshots(root).filter(row=>row.operationId===operationId);
        // The original batch may have been published before the HTTP reply.
        // The identity marker survives later independent source edits.
        const created=before.project.episodes.filter(id=>before.episodes[id].creationOperationId===operationId);
        if(created.length){
            const prior=history.find(row=>row.kind==="before");
            if(!prior)throw Error("Batch episode creation receipt is missing");
            const expected=Object.keys(chapters).sort();
            const actual=created.flatMap(id=>before.episodes[id].sourceChapterFiles?.map(row=>row.file)??[]).sort();
            if(canonicalProduction(expected)!==canonicalProduction(actual))throw new FolderEditConflict(["project.json"]);
            if(!history.some(row=>row.kind==="after"))recordFolderEditSnapshot(root,before,{kind:"after",operationId});
            return {created:created.length,writes:0,episodeIds:created,mediaSubmitted:false as const};
        }
        if(history.some(row=>row.kind==="after")||before.inputHashes["project.json"]!==expectedManifestHash)throw new FolderEditConflict(["project.json"]);
        // The only current Studio entry is the empty-project action. Do not
        // treat a partially built or retired project as a fresh book.
        if(before.project.episodes.length||before.project.retiredEpisodes?.length||before.project.legacyMigration)throw Error("Batch creation requires an empty native project; existing, retired or migrated episodes are preserved");
        const sources=Object.entries(before.sourceFiles!).filter(([file,text])=>/^story\/chapters\/[0-9]+[^/]*\.md$/.test(file)&&text.trim());
        const live=Object.fromEntries(sources.map(([file])=>[file,before.inputHashes[file]]));
        if(canonicalProduction(live)!==canonicalProduction(chapters))throw new FolderEditConflict([...new Set([...Object.keys(live),...Object.keys(chapters)])].filter(file=>live[file]!==chapters[file]));
        if(!sources.length)throw Error("没有章节原文，请先在 story/chapters 下保存按章编号的 Markdown 文件");
        const rows=sources.map(([file,text])=>{
            const no=Number(/^story\/chapters\/([0-9]+)/.exec(file)![1]);
            if(!Number.isSafeInteger(no)||no<=0)throw Error("Invalid chapter number: "+file);
            const title=text.match(/^#{1,6}\s+([^\r\n]+)\s*$/m)?.[1].trim()||`第 ${no} 章`;
            return {file,no,title,sourceFormat:"novel" as const,chars:Array.from(text).filter(c=>!/\s/.test(c)).length};
        }).sort((a,b)=>a.no-b.no);
        const grouping=groupChaptersIntoEpisodes(rows.map(row=>({position:row.no-1,title:row.title,chars:row.chars})),perEpisode);
        if(grouping.oversized.length)throw Error(grouping.diagnostics.join("；"));
        const byNumber=new Map(rows.map(row=>[row.no,row]));
        const plans=grouping.groups.map(group=>{
            const sourceChapterFiles=group.chapterPositions.map(position=>{const {chars,...binding}=byNumber.get(position+1)!;return binding;});
            const episodeId="episode-"+sha(canonicalProduction([operationId,sourceChapterFiles.map(row=>row.file)])).slice(0,32);
            const manifest=folderEpisodeSchema.parse({id:episodeId,title:episodeTitleForGroup(group),scenes:[],sourceChapterFiles,creationOperationId:operationId});
            return {episodeId,files:{"episode.json":encode(manifest),"script.md":"","selections.json":"{}\n"}};
        });
        if(new Set(plans.map(row=>row.episodeId)).size!==plans.length)throw Error("Duplicate episode identity");
        for(const plan of plans)stageFolderEpisode(root,plan.episodeId,plan.files);
        const episodeIds=plans.map(row=>row.episodeId);
        const next=encode(folderProjectSchema.parse({...JSON.parse(before.sourceFiles!["project.json"]),episodes:episodeIds}));
        const prospective=readFolderProject(root,{includeSourceFiles:true,textOverrides:{"project.json":next}});
        if(prospective.project.episodes.length!==episodeIds.length||episodeIds.some(id=>!prospective.episodes[id]))throw Error("Batch episode staging invalid");
        const refreshed=Object.fromEntries(Object.entries(prospective.sourceFiles!).filter(([file,text])=>/^story\/chapters\/[0-9]+[^/]*\.md$/.test(file)&&text.trim()).map(([file])=>[file,prospective.inputHashes[file]]));
        const changed=[...new Set([...Object.keys(chapters),...Object.keys(refreshed)])].filter(file=>chapters[file]!==refreshed[file]);
        if(changed.length)throw new FolderEditConflict(changed);
        recordFolderEditSnapshot(root,before,{kind:"before",operationId});
        replaceFolderSource(root,{path:"project.json",beforeSha256:expectedManifestHash,after:next});
        recordFolderEditSnapshot(root,readFolderProject(root,{includeSourceFiles:true}),{kind:"after",operationId});
        return {created:episodeIds.length,writes:1,episodeIds,mediaSubmitted:false as const};
    });
}

export type FolderEpisodeArchiveRequest={episodeId:string;expectedHash:string;archived:boolean};
export function setFolderEpisodeArchived(root:string,expectedProjectId:string,request:FolderEpisodeArchiveRequest,assertIdle:(project:FolderProject,episodeId:string)=>void){
    const {episodeId,expectedHash,archived}=request;
    if(!isFolderId(episodeId)||!hex(expectedHash)||typeof archived!=="boolean")throw Error("Invalid episode archive request");
    const operationId=sha(canonicalProduction([expectedProjectId,request]));
    return withFolderLock(root,operationId,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists");
        const before=readFolderProject(root,{includeSourceFiles:true}),ep=before.episodes[episodeId],file="episodes/"+episodeId+"/episode.json";
        if(before.project.id!==expectedProjectId||!ep)throw Error("Unknown folder episode");
        const history=listFolderEditSnapshots(root).filter(row=>row.operationId===operationId);
        if(ep.archiveOperationId===operationId&&Boolean(ep.archivedAt)===archived){
            if(history.some(row=>row.kind==="before")&&!history.some(row=>row.kind==="after"))recordFolderEditSnapshot(root,before,{kind:"after",operationId});
            return {episodeId,archived,writes:0,mediaSubmitted:false as const};
        }
        if(before.inputHashes[file]!==expectedHash||history.some(row=>row.kind==="after"))throw new FolderEditConflict([file]);
        if(Boolean(ep.archivedAt)===archived)return {episodeId,archived,writes:0,mediaSubmitted:false as const};
        if(archived)assertIdle(before,episodeId);
        const manifest={...JSON.parse(before.sourceFiles![file]),archiveOperationId:operationId};
        if(archived)manifest.archivedAt=new Date().toISOString();else delete manifest.archivedAt;
        const next=JSON.stringify(folderEpisodeSchema.parse(manifest),null,2)+"\n";
        readFolderProject(root,{textOverrides:{[file]:next}});
        recordFolderEditSnapshot(root,before,{kind:"before",operationId});
        replaceFolderSource(root,{path:file,beforeSha256:expectedHash,after:next});
        recordFolderEditSnapshot(root,readFolderProject(root,{includeSourceFiles:true}),{kind:"after",operationId});
        return {episodeId,archived,writes:1,mediaSubmitted:false as const};
    });
}

export type FolderEpisodeMembershipRequest={episodeId:string;expectedManifestHash:string;action:"retire"|"restore";confirmText?:string};
/** A membership-only change: the sole commit point is project.json. The
 * retired episode's exact directory, media, source and history stay in place. */
export function changeFolderEpisodeMembership(root:string,expectedProjectId:string,request:FolderEpisodeMembershipRequest,assertIdle:(project:FolderProject,episodeId:string)=>void){
    const {episodeId,expectedManifestHash,action}=request;
    if(!isFolderId(episodeId)||!hex(expectedManifestHash)||!["retire","restore"].includes(action))throw Error("Invalid membership request");
    const operationId=sha(canonicalProduction([expectedProjectId,request]));
    return withFolderLock(root,operationId,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists");
        const before=readFolderProject(root,{includeSourceFiles:true});
        if(before.project.id!==expectedProjectId)throw Error("Project identity changed");
        const order=[...before.project.episodes],retired=[...(before.project.retiredEpisodes??[])];
        const index=order.indexOf(episodeId),previous=retired.find(row=>row.id===episodeId);
        const history=listFolderEditSnapshots(root).filter(row=>row.operationId===operationId);
        const marker=before.project.episodeMembershipReceipts?.[episodeId];
        const replay=marker?.operationId===operationId&&marker.action===action&&(action==="retire"?!!previous&&index<0:index>=0&&!previous);
        if(replay){if(!history.some(row=>row.kind==="after")&&history.some(row=>row.kind==="before"))recordFolderEditSnapshot(root,before,{kind:"after",operationId});return {episodeId,action,writes:0,mediaSubmitted:false as const};}
        if(history.some(row=>row.kind==="after")||before.inputHashes["project.json"]!==expectedManifestHash)throw new FolderEditConflict(["project.json"]);
        // Old authoring directories without explicit source associations used
        // positional chapter display. Do not shift their originals on removal.
        const ambiguous=Object.keys(before.sourceFiles!).some(file=>/^story\/chapters\/[0-9]+.*\.md$/.test(file))&&Object.values(before.episodes).some(ep=>!ep.legacyEpisodeId&&ep.sourceText===undefined&&ep.sourceChapterFiles===undefined);
        if(ambiguous)throw Error("Original chapter ownership is not explicit; bind chapter files before changing episode membership");
        if(action==="retire"){
            if(index<0||order.length<=1)throw Error("Cannot remove the last or unknown active episode");
            if(before.episodes[episodeId].archivedAt)throw Error("分集已归档，请先取消归档再移出");
            if(String(request.confirmText??"").replace(/\s/g,"")!==`第${index+1}集`)throw Error("Episode confirmation does not match its current number");
            assertIdle(before,episodeId);
            retired.push({id:episodeId,title:before.episodes[episodeId].title,position:index,operationId,retiredAt:new Date().toISOString()});order.splice(index,1);
        }else{
            if(!previous||index>=0)throw Error("Unknown retired episode");
            order.splice(Math.min(previous.position,order.length),0,episodeId);retired.splice(retired.indexOf(previous),1);
        }
        const next=JSON.stringify(folderProjectSchema.parse({...JSON.parse(before.sourceFiles!["project.json"]),episodes:order,retiredEpisodes:retired,episodeMembershipReceipts:{...before.project.episodeMembershipReceipts,[episodeId]:{action,operationId}}}),null,2)+"\n";
        const prospective=readFolderProject(root,{includeSourceFiles:true,textOverrides:{"project.json":next}});
        if(action==="restore"&&!prospective.episodes[episodeId])throw Error("Retired episode cannot be restored");
        if(action==="restore"&&Object.keys(prospective.sourceFiles!).some(file=>/^story\/chapters\/[0-9]+.*\.md$/.test(file))&&Object.values(prospective.episodes).some(ep=>!ep.legacyEpisodeId&&ep.sourceText===undefined&&ep.sourceChapterFiles===undefined))throw Error("Original chapter ownership is not explicit; bind chapter files before restoring");
        // Original position and before snapshot retain recovery provenance. A
        // restored membership publishes only after every source/media check.
        recordFolderEditSnapshot(root,before,{kind:"before",operationId});
        replaceFolderSource(root,{path:"project.json",beforeSha256:expectedManifestHash,after:next});
        recordFolderEditSnapshot(root,readFolderProject(root,{includeSourceFiles:true}),{kind:"after",operationId});
        return {episodeId,action,writes:1,mediaSubmitted:false as const};
    });
}

/** Publish a checkpoint from a validated caller snapshot without rereading
 * or hashing media while holding the cooperative authoring lock. */
export function checkpointFolderEditSnapshot(root:string,project:FolderProject,operator?:string){
    return withFolderLock(root,"checkpoint",()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists; resume it before checkpointing");
        if(!project.sourceFiles)throw Error("Validated source files required");
        for(const [file,text] of Object.entries(project.sourceFiles)){
            if(isEditableFolderSource(file)&&hashFolderFile(root,file)!==sha(text))throw new FolderEditConflict([file]);
        }
        // Parse all current source paths under the lock; already reviewed
        // media digests suffice to compare the exact source shape, rather
        // than rehashing potentially large videos. Newly referenced media
        // is a source-basis conflict and requires a new validated read.
        const fresh=readFolderProject(root,{includeSourceFiles:true,mediaHash:(_root,file)=>{
            if(!Object.hasOwn(project.inputHashes,file))throw new FolderEditConflict([file]);
            resolveFolderPath(root,file);
            return project.inputHashes[file];
        }});
        const files=Object.fromEntries(Object.keys(fresh.sourceFiles!).filter(isEditableFolderSource).map(file=>[file,fresh.inputHashes[file]]));
        const expected=Object.fromEntries(Object.keys(project.sourceFiles).filter(isEditableFolderSource).map(file=>[file,project.inputHashes[file]]));
        const changed=mismatches(files,expected);
        if(changed.length)throw new FolderEditConflict(changed);
        const mediaHashes=Object.fromEntries(Object.entries(project.inputHashes).filter(([file])=>!Object.hasOwn(project.sourceFiles!,file)));
        const latest=listFolderEditSnapshots(root)[0];
        if(latest?.projectId===project.project.id&&canonicalProduction(latest.files)===canonicalProduction(files)&&canonicalProduction(latest.mediaHashes??{})===canonicalProduction(mediaHashes))return latest;
        return recordFolderEditSnapshot(root,project,{kind:"checkpoint",operator});
    });
}

/** Narrow structural extension: publish new prompt files, change existing
 * sources, and retire (delete) sources whose lineage is recorded in the same
 * transaction. `after === null` means the file is removed by this transaction;
 * the caller must remove every formal reference (Clip entries, selections,
 * boundaries) in the same plan and record a lineage row naming the retired
 * prompt path and its exact prior bytes. Retired content stays recoverable
 * through the before-snapshot's content-addressed history objects. */
export type FolderStructuralChange={path:string;before:string|null;after:string|null;reason?:string;replacementIds?:string[]};
export type FolderStructuralTransaction={
    id:string;projectId:string;inputs:Record<string,string>;postHashes:Record<string,string>;
    changes:FolderStructuralChange[];
};
function structuralDestination(root:string,file:string,created:boolean){
    if(!safeRelative(file)||!isEditableFolderSource(file))throw Error("Invalid structural authoring path");
    if(!created)return resolveFolderPath(root,file);
    if(!newPromptPath.test(file))throw Error("Structural creation permits only new prompts");
    let dir=path.resolve(root);
    for(const part of ["",...file.split("/").slice(0,-1)]){
        if(part)dir=path.join(dir,part);
        const stat=fs.lstatSync(dir);
        if(!stat.isDirectory()||stat.isSymbolicLink())throw Error("Unsafe structural destination");
    }
    return path.join(dir,path.basename(file));
}
function structuralCurrentHash(root:string,change:FolderStructuralChange){
    const file=structuralDestination(root,change.path,change.before===null);
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile()||stat.isSymbolicLink())throw Error("Unsafe structural source");
    return hashFolderFile(root,change.path);
}
/** A retired prompt is legitimate only when the poststate scene graph records
 * its lineage: the exact retired path with the exact retired bytes. This is
 * the same evidence diffFolderEditSnapshot uses to classify a missing prompt
 * as "retired-historical" instead of an unexplained loss. */
function verifyRetireLineage(after:FolderProject,change:FolderStructuralChange){
    if(change.after!==null||change.before===null)return;
    const retiredBytes=change.before;
    const parts=change.path.split("/");
    if(parts.length!==4||parts[0]!=="episodes")throw Error("Retired source must be an episode prompt");
    const episodeId=parts[1],episode=after.episodes[episodeId];
    if(!episode)throw Error("Retired source episode is absent from the poststate");
    const rows:string[]=[];
    for(const scene of Object.values(episode.sceneRecords)){
        if(Array.isArray(scene.clipLineage))for(const row of scene.clipLineage)rows.push(JSON.stringify(row));
    }
    const match=rows.some(row=>{
        try{
            const parsed=JSON.parse(row);
            const sp=parsed?.sourcePrompt;
            if(sp?.path!==change.path||sp?.sha256!==sha(retiredBytes))return false;
            if(change.reason&&parsed.reason!==change.reason)return false;
            if(change.replacementIds?.length){
                const ids=new Set((parsed.successors??[]).map((s:{id:string})=>s.id).concat(parsed.replacementIds??[]));
                if(!change.replacementIds.every(rid=>ids.has(rid)))return false;
            }
            return true;
        }catch{return false;}
    });
    if(!match)throw Error("Retired prompt has no matching lineage row naming its exact bytes: "+change.path);
}
function publishStructuralPrompt(root:string,change:FolderStructuralChange){
    const content=change.after;
    if(typeof content!=="string")throw Error("Structural prompt publication requires authored bytes");
    const target=structuralDestination(root,change.path,true),dir=path.dirname(target);
    const temp=path.join(dir,"."+randomUUID()+".tmp"),fd=fs.openSync(temp,"wx",0o600);
    try{
        try{fs.writeFileSync(fd,content,"utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
        if(structuralDestination(root,change.path,true)!==target)throw Error("Structural destination changed");
        fs.linkSync(temp,target);fsyncDirectory(dir);
    }finally{fs.unlinkSync(temp);}
}
export function applyFolderStructuralTransaction(root:string,transaction:FolderStructuralTransaction,validate:(before:FolderProject,after:FolderProject,replayOrResume:boolean)=>void){
    return withFolderLock(root,transaction.id,()=>applyLockedFolderStructuralTransaction(root,transaction,validate));
}
function applyLockedFolderStructuralTransaction(root:string,transaction:FolderStructuralTransaction,validate:(before:FolderProject,after:FolderProject,replayOrResume:boolean)=>void){
    const {id,inputs,postHashes,changes}=transaction;
    if(!hex(id)||!changes.length)throw Error("Invalid structural transaction");
    {
        const pending=pendingFolderJournals(root).filter(p=>p!==id);
        if(pending.length)throw Error("Another unfinished folder transaction exists");
        const dir=checkedTransactionDir(root),file=journalPath(root,id),existing=readJournal(root,id);
        const manifest=changes.map(change=>({path:change.path,beforeSha256:change.before===null?null:sha(change.before),afterSha256:change.after===null?null:sha(change.after)}));
        const expectedJournal={version:1,kind:"structural",planId:id,projectId:transaction.projectId,changes:manifest};
        if(existing&&(canonicalProduction({...existing,completed:undefined,createdAt:undefined})!==canonicalProduction(expectedJournal)||
            new Set(existing.completed).size!==existing.completed.length||existing.completed.some(p=>!changes.some(c=>c.path===p))))throw Error("Structural journal mismatch");
        if(new Set(changes.map(c=>c.path.toLowerCase())).size!==changes.length)throw Error("Duplicate structural source path");
        const oldOverrides:Record<string,string>={},nextOverrides:Record<string,string>={},created:string[]=[],retired:string[]=[];
        for(const change of changes){
            if(change.after===null){
                // Formal retirement: the exact prior bytes must be pinned, the
                // poststate must not reference the file, and a lineage row must
                // name it. Retired paths are excluded from poststate overrides.
                if(change.before===null||!hex(sha(change.before))||inputs[change.path]!==sha(change.before))throw Error("Invalid structural retirement digest");
                if(Object.hasOwn(postHashes,change.path))throw Error("Retired source must be absent from the poststate");
                if(!change.reason&&!change.replacementIds?.length)throw Error("Retirement requires a reason or replacement ids");
                oldOverrides[change.path]=change.before;
                retired.push(change.path);
            }else if(change.before!==null){
                if(inputs[change.path]!==sha(change.before)||postHashes[change.path]!==sha(change.after))throw Error("Invalid structural pre/post digest");
                oldOverrides[change.path]=change.before;
            }else{
                if(Object.hasOwn(inputs,change.path)||postHashes[change.path]!==sha(change.after))throw Error("Invalid new prompt digest");
                created.push(change.path);
            }
            if(change.after!==null)nextOverrides[change.path]=change.after;
        }
        const afterHashOf=(change:FolderStructuralChange)=>change.after===null?null:sha(change.after);
        const allDone=changes.every(change=>structuralCurrentHash(root,change)===afterHashOf(change));
        for(const change of changes){
            const actual=structuralCurrentHash(root,change),prior=change.before===null?null:sha(change.before),afterHash=afterHashOf(change);
            if(actual!==prior&&(!(existing||allDone)||actual!==afterHash))throw new FolderEditConflict([change.path]);
            if(existing?.completed.includes(change.path)&&actual!==afterHash)throw new FolderEditConflict([change.path]);
        }
        const before=readFolderProject(root,{includeSourceFiles:true,structuralRecoveryId:id,textOverrides:oldOverrides});
        // Read consumed old source dependencies even when retired by the final graph.
        const stale=mismatches(before.inputHashes,inputs);
        if(stale.length)throw new FolderEditConflict(stale);
        const after=readFolderProject(root,{includeSourceFiles:true,structuralRecoveryId:id,textOverrides:nextOverrides,allowMissingPromptOverrides:created});
        const affected=mismatches(after.inputHashes,postHashes);
        if(affected.length)throw new FolderEditConflict(affected);
        if(before.project.id!==transaction.projectId||after.project.id!==transaction.projectId)throw Error("Structural project identity mismatch");
        for(const change of changes)verifyRetireLineage(after,change);
        assertFolderEpisodeArchives(before,after);
        assertFolderInputLocks(before,after);
        validate(before,after,!!existing||allDone);
        if(allDone&&!existing)return {planId:id,status:"already-applied" as const,writes:0,mediaSubmitted:false as const};
        let journal={...expectedJournal,completed:existing?.completed??[],createdAt:existing?.createdAt??new Date().toISOString()};
        if(!existing){recordFolderEditSnapshot(root,before,{kind:"before",operationId:id});writeAtomicFile(dir,path.basename(file),JSON.stringify(journal,null,2)+"\n");}
        let writes=0;
        // New sources first; retire the old formal selection before activating
        // its successor scene. Recovery uses the same saved plan if interrupted.
        for(const change of changes){
            const actual=structuralCurrentHash(root,change),afterHash=afterHashOf(change);
            if(actual!==afterHash){
                if(actual!==(change.before===null?null:sha(change.before)))throw new FolderEditConflict([change.path]);
                if(change.after===null){
                    const destination=resolveFolderPath(root,change.path);
                    const stat=fs.lstatSync(destination);
                    if(!stat.isFile()||stat.isSymbolicLink())throw Error("Unsafe retirement target");
                    fs.unlinkSync(destination);fsyncDirectory(path.dirname(destination));
                }
                else if(change.before===null)publishStructuralPrompt(root,change);
                else replaceFolderSource(root,{path:change.path,beforeSha256:sha(change.before),after:change.after});
                writes++;
            }
            if(!journal.completed.includes(change.path))journal.completed.push(change.path);
            writeAtomicFile(dir,path.basename(file),JSON.stringify(journal,null,2)+"\n");
        }
        const final=readFolderProject(root,{includeSourceFiles:true,structuralRecoveryId:id});
        const broken=mismatches(final.inputHashes,postHashes);
        if(broken.length)throw new FolderEditConflict(broken);
        recordFolderEditSnapshot(root,final,{kind:"after",operationId:id});
        fs.rmSync(file);fsyncDirectory(dir);
        return {planId:id,status:"applied" as const,writes,mediaSubmitted:false as const};
    }
}

export type FolderAssetImageSlot = "portrait"|"main"|"fullbody";
export function folderImageSlot(asset:FolderProject["assets"][string],lookId:string,slot?:FolderAssetImageSlot){
    if(!Object.hasOwn(asset.looks,lookId))throw Error("Unknown asset look");
    const look=asset.looks[lookId];
    const field=slot??(asset.kind!=="character"?"main":look.portrait!=null?"portrait":look.main!=null?"main":"fullbody");
    if((field!=="main"&&asset.kind!=="character")||!["portrait","main","fullbody"].includes(field)||!look[field])
        throw Error("Invalid asset image slot");
    return field;
}
export type FolderAssetImageInput = {
    slot?:FolderAssetImageSlot;
    projectId:string; assetId:string; lookId:string; expectedSha256:string;
    expectedFile?:string; restoreFile?:string; operationId:string; workspaceId:string;
    nodeId:string; bytes:Buffer; sha256:string; extension:string;
};
export type FolderAssetImageReceipt = Pick<FolderAssetImageInput,
    "operationId"|"projectId"|"workspaceId"|"nodeId"|"assetId"|"lookId"|"sha256"> & {
    slot?:FolderAssetImageSlot; requestHash:string; file:string; previousFile:string; previousSha256:string; planId:string;
};
type AssetImageRecord = {
    version:1; committed:boolean; before:string; receipt:FolderAssetImageReceipt;
};

const assetRecordName=(operationId:string)=>"asset-image-"+sha(operationId)+".json";
function assetImageRecord(root:string,operationId:string):AssetImageRecord|null {
    const file=path.join(checkedTransactionDir(root),assetRecordName(operationId));
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile()||stat.nlink!==1)throw Error("Unsafe image receipt");
    const record:AssetImageRecord=JSON.parse(fs.readFileSync(file,"utf8"));
    const r=record?.receipt;
    if(record?.version!==1||typeof record.committed!=="boolean"||r?.operationId!==operationId||
        ![record.before,r.planId,r.requestHash,r.sha256,r.previousSha256].every(hex)||
        !safeRelative(r.file)||!safeRelative(r.previousFile))throw Error("Invalid image receipt");
    return record;
}

/** Recovery is authorized only for an already journaled image operation. */
export function pendingFolderAssetImage(root:string,operationId:string){
    const saved=assetImageRecord(root,operationId);
    return saved&&readJournal(root,saved.receipt.planId)?saved.receipt:null;
}

export function readFolderAssetImageReceipt(root:string,operationId:string):FolderAssetImageReceipt|null {
    const record=assetImageRecord(root,operationId);
    return record?.committed&&!readJournal(root,record.receipt.planId)?record.receipt:null;
}

// Publish immutable bytes before switching the authored pointer. A failure can
// leave an unreferenced file, never a truncated image or an overwritten take.
function publishAssetImage(root:string,file:string,input:FolderAssetImageInput){
    const target=path.join(root,file);
    if(!input.restoreFile&&!fs.lstatSync(target,{throwIfNoEntry:false})){
        const dir=path.dirname(target),temp=path.join(dir,"."+randomUUID()+".tmp");
        const fd=fs.openSync(temp,"wx",0o600);
        try{
            try{fs.writeFileSync(fd,input.bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            fs.linkSync(temp,target);
        }finally{fs.unlinkSync(temp);}
        fsyncDirectory(dir);
    }
    if(hashFolderFile(root,file)!==input.sha256)throw new FolderEditConflict([file]);
}

export function adoptFolderAssetImage(root:string,input:FolderAssetImageInput):FolderAssetImageReceipt {
    const {operationId,projectId,workspaceId,nodeId,assetId,lookId,sha256,expectedSha256,expectedFile,restoreFile}=input;
    const extension=input.extension.replace(/^\./,"").toLowerCase();
    if(![operationId,projectId,workspaceId,nodeId,assetId,lookId].every(id=>typeof id==="string"&&id.trim())||
        !hex(expectedSha256)||!hex(sha256)||!Buffer.isBuffer(input.bytes)||!input.bytes.length||sha(input.bytes)!==sha256||
        !/^(png|jpe?g|webp|avif|gif)$/.test(extension))throw Error("Invalid asset image request");
    const identity={operationId,projectId,workspaceId,nodeId,assetId,lookId,sha256,...(input.slot?{slot:input.slot}:{})};
    const requestHash=sha(JSON.stringify({...identity,expectedSha256,expectedFile,restoreFile,extension}));
    return withFolderLock(root,requestHash,()=>{
        const saved=assetImageRecord(root,operationId);
        if(saved&&saved.receipt.requestHash!==requestHash)throw new FolderEditConflict([operationId]);
        const recovering=saved&&readJournal(root,saved.receipt.planId);
        if(saved?.committed&&!recovering)return saved.receipt;
        const current=readFolderProject(root,{ordinaryRecoveryId:recovering?.planId,includeSourceFiles:true});
        const asset=current.assets[assetId];
        if(current.project.id!==projectId||!asset||!Object.hasOwn(asset.looks,lookId))
            throw new FolderEditConflict([projectId,assetId,lookId]);
        const base=folderAssetRelativePath(asset)+"/",source=base+"asset.json";
        const look=asset.looks[lookId];
        const field=folderImageSlot(asset,lookId,input.slot);
        if(!look[field])throw new FolderEditConflict([source]);
        const file=restoreFile??base+"refined-"+sha256+"."+extension;
        if(!safeRelative(file)||!file.startsWith(base)||file===source)throw Error("Invalid asset image path");
        const previousFile=recovering?saved!.receipt.previousFile:base+look[field];
        const liveFile=base+look[field];
        const switched=recovering&&liveFile===file&&current.inputHashes[file]===sha256;
        if((expectedFile!==undefined&&previousFile!==expectedFile)||!previousFile.startsWith(base)||
            (!switched&&liveFile!==previousFile)||hashFolderFile(root,previousFile)!==expectedSha256)
            throw new FolderEditConflict([source,previousFile]);
        publishAssetImage(root,file,input);
        const authored=JSON.parse(current.sourceFiles![source]);
        authored.looks[lookId][field]=file.slice(base.length);
        const after=liveFile===file?current.sourceFiles![source]:JSON.stringify(authored,null,2)+"\n";
        const before=recovering?saved!.before:current.inputHashes[source];
        const inputs={"project.json":current.inputHashes["project.json"],[source]:before};
        const plan=buildFolderEditPlan(inputs,[{path:source,after}],{readPaths:[source]});
        if(recovering&&plan.id!==recovering.planId)throw new FolderEditConflict([source]);
        const receipt={...identity,requestHash,file,previousFile,previousSha256:expectedSha256,planId:plan.id};
        const write=(committed:boolean)=>{
            const record:AssetImageRecord={version:1,committed,before,receipt};
            writeAtomicFile(checkedTransactionDir(root),assetRecordName(operationId),JSON.stringify(record)+"\n");
        };
        if(!recovering)write(false);
        const commit=()=>{
            if(hashFolderFile(root,file)!==sha256)throw new FolderEditConflict([file]);
            write(true);
        };
        const result=applyLockedFolderEditPlan(root,plan,undefined,{...receipt,commit});
        if(result.status!=="applied")commit();
        return receipt;
    });
}

/** MMX v1 has ordered Clip Pictures, but no shared entity IDs or per-Shot
 * role bindings. Import as distinctly named, locally scoped Pictures; never
 * merge a character by filename or invent original chapter text. Existing
 * formal episodes cannot be overwritten. */
export type FolderPackImportRequest={
    episodeId:string;expectedHash:string;packName:string;prompts:boolean;
    fps:number;size:string;
    segments:Array<{id:string;prompt:string;frames:number;sceneIndex:number;sceneName:string;
        shots:Array<{frames:number;title:string;visual:string;action:string;camera:unknown;dialogues:Array<{speaker:string;text:string}>;imagePrompt:string;videoPrompt:string}>;
        tailFrame:boolean;motionContext:boolean;videoContinuation:boolean;
        pictures:Array<{role:string;sha256:string;extension:"png"|"jpg"|"webp";bytes:Buffer}>}>;
};
export function importFolderDirectorPack(root:string,projectId:string,r:FolderPackImportRequest,assertIdle:(p:FolderProject,id:string)=>void){
    const json=(x:unknown)=>JSON.stringify(x,null,2)+"\n";
    if(!isFolderId(r.episodeId)||!hex(r.expectedHash)||!r.packName.trim()||!Number.isSafeInteger(r.fps)||r.fps<1||!/^[1-9]\d*x[1-9]\d*$/.test(r.size)||!r.segments.length)throw Error("Invalid director pack");
    for(const s of r.segments)for(const pic of s.pictures)if(!Buffer.isBuffer(pic.bytes)||!hex(pic.sha256)||sha(pic.bytes)!==pic.sha256||!["png","jpg","webp"].includes(pic.extension))throw Error("Picture bytes mismatch");
    const {expectedHash,...content}=r;
    const op=sha(canonicalProduction([projectId,{...content,segments:r.segments.map(s=>({...s,pictures:s.pictures.map(({bytes,...pic})=>pic)}))}]));
    const makeId=(...v:unknown[])=>"pack-"+sha(canonicalProduction([op,...v])).slice(0,32);
    const base="episodes/"+r.episodeId,file=base+"/episode.json";
    return withFolderLock(root,op,()=>{
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists");
        const before=readFolderProject(root,{includeSourceFiles:true}),ep=before.episodes[r.episodeId];
        if(before.project.id!==projectId||!ep)throw Error("Unknown episode or changed project");
        if(ep.archivedAt)throw Error("分集已归档，只读");
        const snapshotHistory=listFolderEditSnapshots(root).filter(x=>x.operationId===op);
        const completed=r.prompts&&ep.packImportOperationId===op;
        if(completed){
            const stored=ep.packImportReceipt as {files?:Record<string,string>}|undefined;
            if(!stored?.files||Object.entries(stored.files).some(([name,digest])=>before.inputHashes[name]!==digest))throw new FolderEditConflict([file]);
            if(!snapshotHistory.some(x=>x.kind==="after"))recordFolderEditSnapshot(root,before,{kind:"after",operationId:op});
            return {clips:r.segments.length,shots:r.segments.reduce((n,s)=>n+s.shots.length,0),uploaded:r.segments.reduce((n,s)=>n+s.pictures.length,0),writes:0,mediaSubmitted:false as const};
        }
        if(before.inputHashes[file]!==expectedHash)throw new FolderEditConflict([file]);
        if(r.prompts&&(ep.scenes.length||Object.keys(ep.selections).length||ep.boundaries?.length))throw Error("这一集已有制作内容，请新建空集导入；也可仅导入参考图");
        if(r.prompts){
            assertIdle(before,r.episodeId);
            const history=path.join(root,".canvas","history",r.episodeId),historyEntry=fs.lstatSync(history,{throwIfNoEntry:false});
            if(historyEntry&&(!historyEntry.isDirectory()||historyEntry.isSymbolicLink()||fs.readdirSync(history).length))throw Error("当前集存在历史制作记录，不能覆盖，请新建空集");
        }
        const assets:Array<{asset:ReturnType<typeof folderAssetSchema.parse>;picture:FolderPackImportRequest["segments"][number]["pictures"][number]}>=[],scenes:ReturnType<typeof folderSceneSchema.parse>[]=[];
        const scenePaths:Record<string,string>={},promptPaths:Record<string,string>={},boundaries:NonNullable<typeof ep.boundaries>=[];
        const ids=new Set<string>();
        for(const [i,s] of r.segments.entries()){
            if(!s.id.trim()||ids.has(s.id))throw Error("Duplicate or missing pack segment identity");ids.add(s.id);
            if(r.prompts&&(!s.prompt.trim()||!Number.isSafeInteger(s.frames)||s.frames<=0||s.frames/r.fps>15||!s.shots.length||
                s.shots.some(x=>!Number.isSafeInteger(x.frames)||x.frames<=0)||s.shots.reduce((n,x)=>n+x.frames,0)!==s.frames))throw Error("第 "+(i+1)+" 段镜头帧数或提示词无效");
            if(r.prompts&&i===0&&(s.tailFrame||s.motionContext||s.videoContinuation))throw Error("首段不能引用包外前置视频");
            const clipId=makeId("clip",s.id),shotIds=s.shots.map((_,n)=>makeId("shot",s.id,n));
            const pictures=s.pictures.map((pic,j)=>{
                // Unknown roles and standalone body/turnaround have no honest
                // equivalent in the current file Picture contract. Ref-only
                // import keeps them as unbound catalog pictures with source role.
                if(r.prompts&&!["scene","character_identity","prop"].includes(pic.role))throw Error("第 "+(i+1)+" 段 Picture "+(j+1)+" 的角色不能无损映射；请仅导入参考图，后续明确归属");
                const kind=pic.role==="scene"?"scene":pic.role==="character_identity"?"character":"prop",pictureIdentity=sha(canonicalProduction([projectId,r.episodeId,r.packName,s.id,j,pic.role,pic.sha256])),id="pack-picture-"+pictureIdentity.slice(0,32),name=r.packName+" · "+r.episodeId+" · 段"+(i+1)+" 图"+(j+1)+" "+pictureIdentity.slice(0,8);
                const asset=folderAssetSchema.parse({id,name,kind,defaultLook:"main",looks:{main:{[kind==="character"?"portrait":"main"]:"picture."+pic.extension}},
                    importedPicture:{segmentId:s.id,picture:j+1,role:pic.role,sha256:pic.sha256}});
                assets.push({asset,picture:pic});
                return {assetId:id,kind,purpose:kind==="character"?"identity":kind==="scene"?"environment":"prop",role:pic.role,sha256:pic.sha256};
            });
            if(!r.prompts)continue;
            if(pictures.filter(p=>p.kind==="scene").length>1)throw Error("第 "+(i+1)+" 段含多张独立场景图，缺少逐镜绑定证据");
            // A Clip-level Picture list is attached to its first Shot, the
            // same migration convention used for unassigned old Pictures.
            // No per-Shot character identity is inferred from prose.
            const scene=scenes.at(-1)?.packSceneIndex===s.sceneIndex&&scenes.at(-1)?.scene_name===s.sceneName?scenes.at(-1)!:folderSceneSchema.parse({id:makeId("scene",i),packSceneIndex:s.sceneIndex,scene_name:s.sceneName,shots:[],clips:[]});
            if(scenes.at(-1)!==scene)scenes.push(scene);
            const shots=s.shots.map((x,n)=>({id:shotIds[n],duration:x.frames/r.fps,title:x.title,visual:x.visual,action:x.action,camera:x.camera,dialogues:x.dialogues,imagePrompt:x.imagePrompt,videoPrompt:x.videoPrompt,
                characters:n===0?pictures.filter(p=>p.kind==="character").map(p=>({assetId:p.assetId,presentation:"visible"})):[],
                ...(n===0&&pictures.some(p=>p.kind==="scene")?{scene:{assetId:pictures.find(p=>p.kind==="scene")!.assetId}}:{}),
                props:n===0?pictures.filter(p=>p.kind==="prop").map(p=>({assetId:p.assetId})):[]}));
            const clip={id:clipId,shotIds,videoSize:r.size,packSegmentId:s.id,...(pictures.length?{pictureOrder:pictures.map(p=>({assetId:p.assetId,purpose:p.purpose,shotIds:[shotIds[0]]}))}:{})};
            const next=folderSceneSchema.parse({...scene,shots:[...scene.shots,...shots],clips:[...scene.clips,clip]});scenes[scenes.length-1]=next;
            if(i>0)boundaries.push({from:makeId("clip",r.segments[i-1].id),to:clipId,tailFrame:s.tailFrame,motionContext:s.motionContext,videoContinuation:s.videoContinuation,reason:"导演包原承接设置"});
            promptPaths[base+"/prompts/"+clipId+".md"]=s.prompt;
        }
        if(!r.prompts&&!assets.length)throw Error("资产包没有可导入的参考图");
        for(const scene of scenes)scenePaths[base+"/scenes/"+scene.id+".json"]=json(scene);
        const importedFiles=Object.fromEntries([...Object.entries({...scenePaths,...promptPaths}).map(([name,text])=>[name,sha(text)]),
            ...assets.flatMap(({asset,picture})=>[[folderAssetRelativePath(asset)+"/asset.json",sha(json(asset))],[folderAssetRelativePath(asset)+"/picture."+picture.extension,picture.sha256]])]);
        const nextEpisode=json(folderEpisodeSchema.parse({...JSON.parse(before.sourceFiles![file]),scenes:scenes.map(s=>s.id),boundaries,fps_num:r.fps,fps_den:1,packImportOperationId:op,packImportReceipt:{files:importedFiles}}));
        // Prevalidate the entire intended formal graph in memory before writing
        // any new file, including exact Picture ordering and roles.
        const after:FolderProject={...before,project:{...before.project,formatVersion:2},assets:{...before.assets},episodes:{...before.episodes},inputHashes:{...before.inputHashes}};
        for(const {asset,picture} of assets){
            const imageFile=folderAssetRelativePath(asset)+"/picture."+picture.extension;
            const existing=after.assets[asset.id];
            if(existing&&(canonicalProduction(existing)!==canonicalProduction(asset)||after.inputHashes[imageFile]!==picture.sha256))throw new FolderEditConflict([asset.id]);
            after.assets[asset.id]=asset;after.inputHashes[imageFile]=picture.sha256;
        }
        const assetNames=new Map<string,string>();
        for(const asset of Object.values(after.assets)){
            const name=asset.kind+"/"+asset.name.normalize("NFKC").trim().replace(/\s+/g," ").toLowerCase();
            if(assetNames.has(name)&&assetNames.get(name)!==asset.id)throw Error("导入素材名称与现有资产冲突："+asset.name);
            assetNames.set(name,asset.id);
        }
        const prompts=Object.fromEntries(Object.entries(promptPaths).map(([f,text])=>[path.basename(f,".md"),text]));
        if(r.prompts){
            after.episodes[r.episodeId]={...ep,...JSON.parse(nextEpisode),sceneRecords:Object.fromEntries(scenes.map(s=>[s.id,s])),prompts};
            const rows=resolveFolderReferences(after).filter(x=>x.episodeId===r.episodeId);
            for(const [i,row] of rows.entries()){
                const want=r.segments[i].pictures.map(p=>[p.role,p.sha256]);
                if(row.issues.length||canonicalProduction(row.references.map(p=>[p.role,p.sha256]))!==canonicalProduction(want))throw Error("导入参考图顺序无法核验：第 "+(i+1)+" 段");
            }
            if(rows.length!==r.segments.length)throw Error("导入分段数量不一致");
            const checked=validateFolderReferences(after).filter(x=>x.episodeId===r.episodeId);
            for(const [i,row] of checked.entries())if(r.segments[i].pictures.length&&row.issues.length)throw Error(row.issues.map(x=>x.message).join("; "));
        }
        for(const [relative,text] of Object.entries({...scenePaths,...promptPaths})){
            const existing=fs.lstatSync(path.join(root,relative),{throwIfNoEntry:false});
            if(existing&&(!existing.isFile()||existing.isSymbolicLink()||existing.nlink!==1||hashFolderFile(root,relative)!==sha(text)))throw new FolderEditConflict([relative]);
        }
        // All new assets are individually complete before publication and
        // never replace existing content. A replay reuses exact assets/files.
        // New scenes/prompts stay invisible until the episode manifest commits.
        const beforeSnapshot=snapshotHistory.find(x=>x.kind==="before");
        if(!beforeSnapshot)recordFolderEditSnapshot(root,before,{kind:"before",operationId:op});
        let writes=0;
        const ensureDir=(rel:string)=>{
            let dir=path.resolve(root);
            for(const part of rel.split("/")){
                dir=path.join(dir,part);
                const st=fs.lstatSync(dir,{throwIfNoEntry:false});
                if(!st)fs.mkdirSync(dir);
                else if(!st.isDirectory()||st.isSymbolicLink())throw Error("Unsafe import directory");
            }
            return dir;
        };
        const writeNew=(relative:string,bytes:Buffer)=>{
            const dir=ensureDir(path.posix.dirname(relative)),dest=path.join(dir,path.basename(relative));
            const existing=fs.lstatSync(dest,{throwIfNoEntry:false});
            if(existing){if(!existing.isFile()||existing.isSymbolicLink()||existing.nlink!==1||hashFolderFile(root,relative)!==sha(bytes))throw new FolderEditConflict([relative]);return;}
            const temp=path.join(dir,"."+randomUUID()+".tmp"),fd=fs.openSync(temp,"wx",0o600);
            try{try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.linkSync(temp,dest);fsyncDirectory(dir);writes++;}
            finally{fs.unlinkSync(temp);}
        };
        for(const {asset,picture} of assets){
            const relative=folderAssetRelativePath(asset),parent=ensureDir(path.posix.dirname(relative)),dest=path.join(root,relative);
            if(fs.lstatSync(dest,{throwIfNoEntry:false})){
                if(hashFolderFile(root,relative+"/asset.json")!==sha(json(asset))||hashFolderFile(root,relative+"/picture."+picture.extension)!==picture.sha256)throw new FolderEditConflict([relative]);
                continue;
            }
            // Stage outside the enumerated asset root (readFolderProject reads
            // every child directory there). Rename a complete new asset only.
            const stage=fs.mkdtempSync(path.join(ensureDir(".canvas/cache"),"pack-asset-"));
            for(const [name,bytes] of [["asset.json",Buffer.from(json(asset))],["picture."+picture.extension,picture.bytes]] as const){
                const fd=fs.openSync(path.join(stage,name),"wx",0o600);try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            }
            fsyncDirectory(stage);
            if(fs.readdirSync(parent).some(n=>n.toLowerCase()===asset.id.toLowerCase()))throw new FolderEditConflict([relative]);
            fs.renameSync(stage,dest);fsyncDirectory(parent);writes++;
        }
        if(r.prompts){
            for(const [relative,text] of Object.entries({...scenePaths,...promptPaths}))writeNew(relative,Buffer.from(text));
            // Format 2 is required by an explicit Picture order; no authored
            // old source bytes change except this documented format upgrade.
            if(before.project.formatVersion===1&&assets.length){
                const manifest=json(folderProjectSchema.parse({...before.project,formatVersion:2}));
                replaceFolderSource(root,{path:"project.json",beforeSha256:before.inputHashes["project.json"],after:manifest});writes++;
            }
            const prospective=readFolderProject(root,{includeSourceFiles:true,textOverrides:{[file]:nextEpisode}});
            assertFolderEpisodeArchives(before,prospective);assertFolderInputLocks(before,prospective);
            const checked=validateFolderReferences(prospective).filter(x=>x.episodeId===r.episodeId);
            for(const [i,row] of checked.entries()){
                if(canonicalProduction(row.references.map(p=>[p.role,p.sha256]))!==canonicalProduction(r.segments[i].pictures.map(p=>[p.role,p.sha256])))throw Error("Imported Picture verification failed");
                // Prompt-only packs may name absent Pictures. Retain their
                // authoritative source as a draft; the existing preflight rejects it.
                if(r.segments[i].pictures.length&&row.issues.length)throw Error(row.issues.map(x=>x.message).join("; "));
            }
            replaceFolderSource(root,{path:file,beforeSha256:expectedHash,after:nextEpisode});writes++;
        }
        const final=readFolderProject(root,{includeSourceFiles:true});
        if(writes||!snapshotHistory.some(x=>x.kind==="after"))recordFolderEditSnapshot(root,final,{kind:"after",operationId:op});
        return {clips:r.prompts?r.segments.length:0,shots:r.prompts?r.segments.reduce((n,s)=>n+s.shots.length,0):0,uploaded:assets.length,writes,mediaSubmitted:false as const};
    });
}

export type FolderEpisodeSplitRequest={episodeId:string;afterTargetIds:string[];titles?:string[];expectedTargetOrder?:string[]};
type SplitGroup={episodeId:string;episodeNumber:number;title:string;targetIds:string[];selectedVideos:number};
type SplitStage={episodeId:string;files:Record<string,string>};
type FolderEpisodeSplitPlan={version:1;kind:"episode-split";id:string;projectId:string;request:FolderEpisodeSplitRequest;groups:SplitGroup[];inputs:Record<string,string>;postHashes?:Record<string,string>;changes:FolderStructuralChange[];stages:SplitStage[];historyPins:Record<string,string>};
const splitJson=(x:unknown)=>JSON.stringify(x,null,2)+"\n";

/** Only exact source anchors are accepted. An unanchored group may not
 * substitute a guessed proportional cut, chapter number, or rewritten text. */
function splitAuthoredText(text:string,groups:Array<Array<unknown>>){
    if(!text.trim())return {parts:groups.map((_,i)=>i===0?text:""),starts:groups.map(()=>0)};
    const starts=[0];let end=0;
    for(const [i,rows] of groups.entries()){
        const spans=rows.flatMap(raw=>{
            const shot=raw as {sourceQuote?:unknown;sourceAnchor?:{unit?:string;start?:number;end?:number;sourceDigest?:string}};
            const q=shot.sourceQuote;
            if(typeof q!=="string"||!q.trim())return [];
            const a=shot.sourceAnchor;
            if(a?.unit==="utf16"&&a.sourceDigest===sha(text)&&Number.isSafeInteger(a.start)&&Number.isSafeInteger(a.end)&&a.start!>=0&&a.end!<=text.length&&text.slice(a.start,a.end)===q)return [{start:a.start!,end:a.end!}];
            const at=text.indexOf(q);
            if(at<0||text.indexOf(q,at+1)>=0)return [];
            return [{start:at,end:at+q.length}];
        });
        if(!spans.length||spans.some((s,n)=>n>0&&s.start<spans[n-1].start))throw Error("无法核验原文切点：分组缺少唯一顺序原文锚点");
        if(i){if(spans[0].start<end||spans[0].start<=starts.at(-1)!)throw Error("原文锚点跨拆集边界或重叠");starts.push(spans[0].start);}
        end=Math.max(end,...spans.map(s=>s.end));
    }
    return {parts:starts.map((at,i)=>text.slice(at,starts[i+1]??text.length)),starts};
}

/** Map whole chapters to groups from exact source evidence, not their ordinal
 * or a proportional text split. Every bound chapter must be accounted for
 * and appear in exactly one contiguous group. The source text format follows
 * the existing pipeline's chapter bodies joined by two newlines. */
function splitBoundChapters(project:FolderProject,episode:FolderProject["episodes"][string],groups:Array<Array<unknown>>){
    const chapters=episode.sourceChapterFiles!;
    if(chapters.length<groups.length||chapters.some((chapter,i)=>i>0&&chapter.no<=chapters[i-1].no))throw Error("拆集需要按明确顺序绑定的完整章节");
    const bodies=chapters.map(c=>project.sourceFiles?.[c.file]);
    if(bodies.some(body=>!body?.trim()))throw Error("绑定章节正文缺失或为空，不能拆集");
    const texts=bodies as string[],text=texts.join("\n\n"),digest=sha(text),starts:number[]=[];
    let at=0;for(const body of texts){starts.push(at);at+=body.length+2;}
    const owners=new Map<number,number>();
    for(const [group,shots] of groups.entries()){
        let previousStart=-1;
        for(const raw of shots){
            const shot=raw as {sourceQuote?:unknown;sourceAnchor?:{unit?:string;start?:number;end?:number;sourceDigest?:string}};
            const q=shot.sourceQuote;
            if(typeof q!=="string"||!q.trim())continue;
            const a=shot.sourceAnchor;
            let start:number;
            if(a?.unit==="utf16"&&a.sourceDigest===digest&&Number.isSafeInteger(a.start)&&Number.isSafeInteger(a.end)&&a.start!>=0&&a.end!<=text.length&&text.slice(a.start,a.end)===q)start=a.start!;
            else{
                start=text.indexOf(q);
                if(start<0||text.indexOf(q,start+1)>=0)throw Error("章节镜头引用无法唯一定位："+q.slice(0,40));
            }
            if(start<previousStart)throw Error("章节镜头引用顺序与原文不一致");
            previousStart=start;
            const index=starts.findIndex((offset,n)=>start>=offset&&start+q.length<=offset+texts[n].length);
            if(index<0)throw Error("镜头引用跨越章节边界，不能按整章拆集");
            if(owners.has(index)&&owners.get(index)!==group)throw Error("同一章节跨拆集切点，请选择其他切点");
            owners.set(index,group);
        }
    }
    const grouped=groups.map((_,i)=>chapters.filter((_c,n)=>owners.get(n)===i));
    if(owners.size!==chapters.length||grouped.some(c=>!c.length)||canonicalProduction(grouped.flat())!==canonicalProduction(chapters))throw Error("无法证明所有章节按顺序完整归属到新分集");
    const offsets=grouped.map(c=>starts[chapters.indexOf(c[0])]);
    const parts=grouped.map(c=>c.map(ch=>texts[chapters.indexOf(ch)]).join("\n\n"));
    return {text,grouped,parts,starts:offsets,scriptParts:offsets.map((start,i)=>text.slice(start,offsets[i+1]??text.length))};
}

function buildFolderEpisodeSplit(root:string,before:FolderProject,r:FolderEpisodeSplitRequest):FolderEpisodeSplitPlan{
    const ep=before.episodes[r.episodeId],source=before.sourceFiles;
    if(!ep||!source||!isFolderId(r.episodeId))throw Error("未知分集");
    if(ep.archivedAt)throw Error("分集已归档，请先取消归档");
    if(ep.splitOrigin||ep.splitOperation||ep.splitHistory&&Object.keys(ep.splitHistory).length)throw Error("该集已有拆集继承历史，暂不支持再次拆分");
    if(ep.sourceText===undefined&&!ep.sourceChapterFiles?.length)throw Error("拆集需要明确的本集独立原文或绑定章节");
    if(Object.keys(source).some(file=>/^story\/chapters\/[0-9]+.*\.md$/.test(file))&&Object.values(before.episodes).some(row=>!row.legacyEpisodeId&&row.sourceText===undefined&&row.sourceChapterFiles===undefined))throw Error("其他分集仍依赖按位置关联原文，请先确认章节归属");
    if(Object.keys(ep).some(k=>["packImportOperationId","packImportReceipt"].includes(k)))throw Error("该集带有导演包导入回执，暂不拆分");
    const all=ep.scenes.flatMap(id=>ep.sceneRecords[id].clips.map(c=>({clip:c,sceneId:id})));
    if(r.expectedTargetOrder&&canonicalProduction(r.expectedTargetOrder)!==canonicalProduction(all.map(row=>row.clip.id)))throw new FolderEditConflict(["正式剧情段顺序已变化，请重新核对切点"]);
    if(ep.scenes.some(id=>!ep.sceneRecords[id].clips.length))throw Error("分集存在空场次，先分配或确认其归属后再拆集");
    if(!r.afterTargetIds.length||new Set(r.afterTargetIds).size!==r.afterTargetIds.length)throw Error("请选择有效剧情段切点");
    const cuts=r.afterTargetIds.map(id=>all.findIndex(c=>c.clip.id===id)+1);
    if(cuts.some((n,i)=>n<=0||n>=all.length||i>0&&n<=cuts[i-1]))throw Error("切点必须按正式段顺序排列且不是末段");
    if(r.titles&&(r.titles.length!==cuts.length+1||r.titles.some(x=>!x.trim())))throw Error("标题数与拆分组数不一致");
    for(const n of cuts){
        const from=all[n-1],to=all[n];
        if(from.sceneId===to.sceneId)throw Error("切点必须位于完整场次之间："+from.clip.id);
        if(ep.boundaries?.some(b=>b.from===from.clip.id&&b.to===to.clip.id&&(b.tailFrame||b.motionContext||b.videoContinuation)))throw Error("切点存在视频接续依赖，请先核对并明确改为独立切换");
    }
    const adj=new Map(all.slice(1).map((c,i)=>[all[i].clip.id,c.clip.id]));
    if(ep.boundaries?.some(b=>adj.get(b.from)!==b.to)||new Set((ep.boundaries??[]).map(b=>b.from)).size!==(ep.boundaries??[]).length)throw Error("分集存在不明确的接续边界");
    const lists=[0,...cuts].map((at,i)=>all.slice(at,cuts[i]??all.length));
    const scenes=lists.map(rows=>[...new Set(rows.map(row=>row.sceneId))]);
    const shotGroups=scenes.map(ids=>ids.flatMap(id=>ep.sceneRecords[id].shots));
    if(lists.slice(1).some(rows=>rows.some(row=>row.clip.inputLocked)))throw Error("移动的剧情段输入已锁定，请先解锁");
    for(const id of ep.scenes)if(Array.isArray(ep.sceneRecords[id].clipLineage)&&ep.sceneRecords[id].clipLineage.length)throw Error("该集存在既有分段结构历史，暂不自动跨集归属");
    // Preserve text verbatim. If an independently edited production script
    // does not have these same exact anchors, the preview is blocked.
    const chapterSplit=ep.sourceChapterFiles?.length?splitBoundChapters(before,ep,shotGroups):undefined;
    const originalText=chapterSplit?.text??ep.sourceText!;
    const original=chapterSplit??splitAuthoredText(originalText,shotGroups);
    const script=ep.script===originalText&&chapterSplit?{parts:chapterSplit.scriptParts,starts:chapterSplit.starts}:ep.script===originalText?original:splitAuthoredText(ep.script,shotGroups);
    const historyPins:Record<string,string>={},historyByClip:Record<string,NonNullable<FolderProject["episodes"][string]["splitHistory"]>[string]>=Object.create(null);
    for(const row of all){
        const clipId=row.clip.id,h=readFolderHistory(before,ep.id,clipId),records=Object.fromEntries([...h.attempts,...h.takes].map(item=>[item.kind+"-"+item.id,folderExecutionHash(item)]));
        for(const take of h.takes)if(hashFolderFile(root,take.file)!==take.sha256)throw Error("历史视频摘要不匹配："+clipId);
        const selection=ep.selections[clipId];
        if(selection?.takeId&&!h.takes.some(t=>t.id===selection.takeId&&t.file===selection.file&&t.sha256===before.inputHashes[selection.file]))throw Error("当前选片的历史归属未核实："+clipId);
        historyByClip[clipId]={episodeId:ep.id,records};
        historyPins[clipId]=folderExecutionHash(records);
    }
    const identity=sha(canonicalProduction([before.project.id,r,before.inputHashes,historyPins]));
    const sourceIndex=before.project.episodes.indexOf(ep.id);
    const groups=lists.map((rows,i)=>({episodeId:i===0?ep.id:"episode-"+sha(canonicalProduction([identity,i])).slice(0,32),
        episodeNumber:sourceIndex+i+1,title:r.titles?.[i]?.trim()??(i===0?ep.title:ep.title+"（"+(i+1)+"）"),
        targetIds:rows.map(row=>row.clip.id),selectedVideos:rows.filter(row=>!!ep.selections[row.clip.id]).length}));
    const raw=JSON.parse(source["episodes/"+ep.id+"/episode.json"]);
    const supported=new Set(["id","title","scenes","sourceText","sourceFormat","sourceChapterFiles","boundaries","fps_num","fps_den","defaults","directingRules","canvasLayout","creationOperationId","archiveOperationId","legacyEpisodeId","legacyEpisodeNumber","legacyRevision","legacyCheckout"]);
    if(Object.keys(raw).some(k=>!supported.has(k)&&raw[k]!=null))throw Error("分集存在尚未核对的扩展数据，不能安全拆分");
    const changes:FolderStructuralChange[]=[],stages:SplitStage[]=[];
    const change=(file:string,after:string)=>{if(source[file]!==after)changes.push({path:file,before:source[file],after});};
    for(const [i,g] of groups.entries()){
        const member=new Set(g.targetIds),files:Record<string,string>={};
        const selection=Object.fromEntries(Object.entries(ep.selections).filter(([id])=>member.has(id)));
        const boundaries=(ep.boundaries??[]).filter(b=>member.has(b.from)&&member.has(b.to));
        const movedHistory=Object.fromEntries(g.targetIds.filter(id=>Object.keys(historyByClip[id].records).length).map(id=>[id,historyByClip[id]]));
        const manifest={...raw,id:g.episodeId,title:g.title,scenes:scenes[i],sourceText:chapterSplit?undefined:original.parts[i],sourceChapterFiles:chapterSplit?.grouped[i],boundaries,
            ...(i>0?{legacyEpisodeId:undefined,legacyEpisodeNumber:undefined,legacyRevision:undefined,legacyCheckout:undefined,archiveOperationId:undefined,creationOperationId:undefined,splitOperation:undefined,splitHistory:movedHistory,splitOrigin:{episodeId:ep.id,operation:identity}}:{splitOperation:{id:identity,destinations:groups.map(x=>x.episodeId)}})};
        // Layout remains a view hint only. Keep the original layout in the
        // original episode (and all exact original bytes in edit history).
        if(i>0)delete manifest.canvasLayout;
        files["episode.json"]=splitJson(folderEpisodeSchema.parse(manifest));
        files["script.md"]=script.parts[i];files["selections.json"]=splitJson(selection);
        for(const sceneId of scenes[i]){
            const rel="scenes/"+sceneId+".json",scene=ep.sceneRecords[sceneId];
            // The original anchor remains in immutable edit history. Rebase
            // only anchors with exact UTF-16 source evidence for the new text.
            const shots=scene.shots.map(shot=>{
                if(shot.sourceAnchor===undefined)return shot;
                const a=shot.sourceAnchor as {unit?:string;start?:number;end?:number;sourceDigest?:string};
                if(a.unit!=="utf16"||a.sourceDigest!==sha(originalText)||!Number.isSafeInteger(a.start)||!Number.isSafeInteger(a.end)||
                    a.start!<original.starts[i]||a.end!<=a.start!||a.end!>original.starts[i]+original.parts[i].length||original.parts[i].slice(a.start!-original.starts[i],a.end!-original.starts[i])!==shot.sourceQuote)throw Error("镜头原文锚点无法重定位："+shot.id);
                return {...shot,sourceAnchor:{...a,start:a.start!-original.starts[i],end:a.end!-original.starts[i],sourceDigest:sha(original.parts[i])}};
            });
            files[rel]=canonicalProduction(shots)===canonicalProduction(scene.shots)?source["episodes/"+ep.id+"/"+rel]:splitJson(folderSceneSchema.parse({...scene,shots}));
            for(const c of scene.clips)files["prompts/"+c.id+".md"]=ep.prompts[c.id];
        }
        if(i===0){
            for(const [rel,text] of Object.entries(files))change("episodes/"+ep.id+"/"+rel,text);
        }else stages.push({episodeId:g.episodeId,files});
    }
    const manifest={...before.project,episodes:[...before.project.episodes.slice(0,sourceIndex),...groups.map(g=>g.episodeId),...before.project.episodes.slice(sourceIndex+1)]};
    change("project.json",splitJson(folderProjectSchema.parse(manifest)));
    return {version:1,kind:"episode-split",id:identity,projectId:before.project.id,request:r,groups,inputs:before.inputHashes,changes,stages,historyPins};
}

export function previewFolderEpisodeSplit(root:string,projectId:string,r:FolderEpisodeSplitRequest,assertIdle:(p:FolderProject,id:string)=>void){
    const p=readFolderProject(root,{includeSourceFiles:true});
    if(p.project.id!==projectId)throw Error("Project identity changed");
    assertIdle(p,r.episodeId);
    const plan=buildFolderEpisodeSplit(root,p,r);
    const ep=p.episodes[r.episodeId];
    const rows=ep.scenes.flatMap((sceneId,sceneIndex)=>{
        const scene=ep.sceneRecords[sceneId];
        return scene.clips.map(clip=>{
            const shot=scene.shots.find(row=>row.id===clip.shotIds[0]);
            const label=[shot?.title,shot?.sourceQuote,shot?.visual].find(value=>typeof value==="string"&&value.trim());
            return {id:clip.id,scene:sceneIndex+1,label:typeof label==="string"?label.trim().slice(0,80):""};
        });
    }).map((row,index)=>({...row,no:index+1}));
    const boundaries=r.afterTargetIds.map(id=>{
        const index=rows.findIndex(row=>row.id===id);
        return {from:rows[index],to:rows[index+1]};
    });
    return {sourceEpisodeId:r.episodeId,planHash:plan.id,groups:plan.groups,boundaries,blockedIssues:[],predictedNewVideoGenerations:0 as const};
}

const splitPlanName=(id:string)=>"episode-split-"+id+".json";
function readEpisodeSplitPlan(root:string,id:string):FolderEpisodeSplitPlan|null{
    if(!hex(id))throw Error("Invalid episode split plan");
    const file=path.join(checkedTransactionDir(root),splitPlanName(id)),st=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!st)return null;
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error("Unsafe episode split plan");
    const plan=JSON.parse(fs.readFileSync(file,"utf8")) as FolderEpisodeSplitPlan;
    if(plan.id!==id||plan.version!==1||plan.kind!=="episode-split")throw Error("Invalid episode split receipt");
    return plan;
}

function publishEpisodeSplit(root:string,plan:FolderEpisodeSplitPlan,assertIdle:(p:FolderProject,id:string)=>void){
    const {id}=plan;
    const journal=readJournal(root,id);
    for(const change of plan.changes){
        const actual=hashFolderFile(root,change.path),prior=sha(change.before!),next=sha(change.after!);
        if(actual!==prior&&(!journal||actual!==next))throw new FolderEditConflict([change.path]);
    }
    // During recovery the exact preimage is available through the existing
    // structural journal. No original task is moved, cloned or resubmitted.
    const oldOverrides=Object.fromEntries(plan.changes.map(c=>[c.path,c.before!]));
    const before=readFolderProject(root,{includeSourceFiles:true,structuralRecoveryId:id,textOverrides:oldOverrides});
    const expected=buildFolderEpisodeSplit(root,before,plan.request);
    const {postHashes:_,...basis}=plan;
    if(canonicalProduction(expected)!==canonicalProduction(basis))throw Error("拆集源稿、选片或历史回执已经变化");
    if(!readJournal(root,id))assertIdle(before,plan.request.episodeId);
    for(const stage of plan.stages)stageFolderEpisode(root,stage.episodeId,stage.files);
    const overrides=Object.fromEntries(plan.changes.map(c=>[c.path,c.after!]));
    const after=readFolderProject(root,{includeSourceFiles:true,structuralRecoveryId:id,textOverrides:overrides});
    assertFolderEpisodeArchives(before,after);assertFolderInputLocks(before,after);
    const preRefs=resolveFolderReferences(before),postRefs=resolveFolderReferences(after);
    for(const g of plan.groups)for(const clipId of g.targetIds){
        const origin=before.episodes[plan.request.episodeId],dest=after.episodes[g.episodeId];
        if(origin.prompts[clipId]!==dest.prompts[clipId]||canonicalProduction(origin.selections[clipId])!==canonicalProduction(dest.selections[clipId]))throw Error("拆集输入或选片不一致："+clipId);
        const old=preRefs.find(r=>r.episodeId===origin.id&&r.clipId===clipId),next=postRefs.find(r=>r.episodeId===dest.id&&r.clipId===clipId);
        if(!old||!next||canonicalProduction(old.references)!==canonicalProduction(next.references)||canonicalProduction(old.issues)!==canonicalProduction(next.issues))throw Error("拆集参考图变更："+clipId);
        const expectedHistory=readFolderHistory(before,origin.id,clipId),newHistory=readFolderHistory(after,dest.id,clipId);
        if(expectedHistory.takes.some(t=>!newHistory.takes.some(n=>n.id===t.id&&n.file===t.file&&n.sha256===t.sha256)))throw Error("拆集历史归属无法核对："+clipId);
    }
    const transaction={id,projectId:plan.projectId,inputs:plan.inputs,postHashes:after.inputHashes,changes:plan.changes};
    if(plan.postHashes&&canonicalProduction(plan.postHashes)!==canonicalProduction(transaction.postHashes))throw new FolderEditConflict(["拆集预览"]);
    if(!plan.postHashes)writeAtomicFile(checkedTransactionDir(root),splitPlanName(id),splitJson({...plan,postHashes:transaction.postHashes}));
    return applyLockedFolderStructuralTransaction(root,transaction,()=>{});
}

export function applyFolderEpisodeSplit(root:string,projectId:string,r:FolderEpisodeSplitRequest,expectedPlanHash:string,assertIdle:(p:FolderProject,id:string)=>void){
    if(!hex(expectedPlanHash))throw Error("Invalid split preview");
    return withFolderLock(root,expectedPlanHash,()=>{
        const saved=readEpisodeSplitPlan(root,expectedPlanHash);
        if(saved){
            if(saved.projectId!==projectId||canonicalProduction(saved.request)!==canonicalProduction(r))throw Error("拆集请求与原回执不一致");
            if(!readJournal(root,saved.id)){
                const current=readFolderProject(root);
                const marker=current.episodes[r.episodeId]?.splitOperation as {id:string}|undefined;
                if(marker?.id===saved.id&&saved.groups.every(g=>current.project.episodes.includes(g.episodeId)))return {planId:saved.id,writes:0,mediaSubmitted:false as const};
            }
            return publishEpisodeSplit(root,saved,assertIdle);
        }
        if(pendingFolderJournals(root).length)throw Error("An unfinished folder transaction exists");
        const p=readFolderProject(root,{includeSourceFiles:true});
        if(p.project.id!==projectId)throw Error("Project identity changed");
        assertIdle(p,r.episodeId);
        const plan=buildFolderEpisodeSplit(root,p,r);
        if(plan.id!==expectedPlanHash)throw new FolderEditConflict(["拆集预览"]);
        writeAtomicFile(checkedTransactionDir(root),splitPlanName(plan.id),splitJson(plan));
        return publishEpisodeSplit(root,plan,assertIdle);
    });
}

/** Only resume an already-started structural publication on open. A preview
 * or a staged-but-uncommitted request is never automatically applied. */
export function recoverFolderEpisodeSplit(root:string,assertIdle:(p:FolderProject,id:string)=>void){
    for(const id of pendingFolderJournals(root)){
        const plan=readEpisodeSplitPlan(root,id);
        if(plan)withFolderLock(root,id,()=>publishEpisodeSplit(root,plan,assertIdle));
    }
}
