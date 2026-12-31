import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash, randomUUID} from "node:crypto";
import {hashFolderFile, readFolderProject, resolveFolderPath} from "./folder-project.js";

export type FolderFileChange = {path:string;beforeSha256:string;after:string};
export type FolderEditPlan = {
    version:1;
    inputs:Record<string,string>;
    changes:FolderFileChange[];
    id:string;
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

// Only the source text consumed by the current folder format is editable here.
// In particular, neither media nor a historical receipt can be replaced via a plan.
export const isEditableFolderSource=(relative:string)=>relative==="project.json"||
    (relative.startsWith("story/")&&relative.toLowerCase().endsWith(".md")&&safeRelative(relative))||
    /^assets\/(characters|scenes|props)\/[A-Za-z0-9][A-Za-z0-9_-]*\/asset\.json$/.test(relative)||
    /^episodes\/[A-Za-z0-9][A-Za-z0-9_-]*\/(episode\.json|script\.md|selections\.json|(scenes\/[A-Za-z0-9][A-Za-z0-9_-]*\.json)|(prompts\/[A-Za-z0-9][A-Za-z0-9_-]*\.md))$/.test(relative);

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
export function buildFolderEditPlan(inputs:Readonly<Record<string,string>>,changes:readonly PlanChange[]):FolderEditPlan {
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
    const payload={version:1 as const,inputs:snapshot,changes:next};
    return {...payload,id:sha(JSON.stringify(payload))};
}

function verifiedPlan(value:FolderEditPlan):FolderEditPlan {
    if(!value||value.version!==1||!hex(value.id)||!Array.isArray(value.changes)||
        value.changes.some(change=>!change||!hex(change.beforeSha256)))throw new Error("Invalid folder edit plan");
    const plan=buildFolderEditPlan(value.inputs,value.changes);
    if(plan.id!==value.id||plan.changes.length!==value.changes.length)throw new Error("Folder edit plan digest mismatch");
    return plan;
}

function mismatches(actual:Readonly<Record<string,string>>,expected:Readonly<Record<string,string>>):string[] {
    return [...new Set([...Object.keys(actual),...Object.keys(expected)])].filter(file=>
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

function withFolderLock<T>(root:string,planId:string,work:()=>T):T {
    const dir=checkedTransactionDir(root),lock=path.join(dir,"edit.lock");
    let fd:number;
    try{fd=fs.openSync(lock,"wx",0o600);}
    catch(error){
        if((error as NodeJS.ErrnoException).code==="EEXIST")throw new Error("Folder edit is locked by another writer or interrupted session (.canvas/transactions/edit.lock). Verify the writer has stopped before removing a stale lock.");
        throw error;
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
    writes:number; postHashes:Record<string,string>; completedAt:string; mediaSubmitted:false;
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
    const file=journalPath(root,planId);
    if(!fs.existsSync(file))return null;
    const value=JSON.parse(fs.readFileSync(file,"utf8"));
    if(value?.version!==1||value.planId!==planId||!Array.isArray(value.changes)||!Array.isArray(value.completed))throw new Error("Invalid folder transaction journal");
    return value;
}
export function pendingFolderJournals(root:string) {
    const dir=checkedTransactionDir(root);
    return fs.readdirSync(dir).filter(name=>/^journal-[a-f0-9]{64}\.json$/.test(name)).map(name=>name.slice(8,-5));
}
/** Use exact project hashes and a fully validated prospective file set. No
 * runtime/back-end dependency, no generation, no mutation of historical media.
 * Cooperating writers serialize their actual edits; uncooperative editors
 * must not edit the same project during the small hash-to-rename window.
 * Multi-file plans use a prepared journal with per-file backups so an
 * interrupted commit can be resumed or rejected without half-applied state. */
export function applyFolderEditPlan(root:string,input:FolderEditPlan,receiptFile?:string):FolderApplyResult {
    const plan=verifiedPlan(input),changes=plan.changes;
    const afterHashes={...plan.inputs};
    for(const change of changes)afterHashes[change.path]=sha(change.after);
    const result=(status:FolderApplyResult["status"],writes=0,projectId=""):FolderApplyResult=>{
        const receipt:FolderReceipt={version:1,planId:plan.id,projectId,status,writes,postHashes:afterHashes,completedAt:new Date().toISOString(),mediaSubmitted:false};
        if(receiptFile)fs.writeFileSync(receiptFile,JSON.stringify(receipt,null,2)+"\n");
        return {planId:plan.id,status,writes,mediaSubmitted:false};
    };
    if(!changes.length){
        const stale=mismatches(readFolderProject(root).inputHashes,plan.inputs);
        if(stale.length)throw new FolderEditConflict(stale);
        return result("no-changes",0,readFolderProject(root).project.id);
    }
    const allDone=changes.every(change=>hashFolderFile(root,change.path)===afterHashes[change.path]);
    if(allDone&&!readJournal(root,plan.id)){
        const changed=mismatches(readFolderProject(root).inputHashes,afterHashes);
        if(changed.length)throw new FolderEditConflict(changed);
        return result("already-applied",0,readFolderProject(root).project.id);
    }
    return withFolderLock(root,plan.id,()=>{
        const existing=readJournal(root,plan.id);
        const others=pendingFolderJournals(root).filter(id=>id!==plan.id);
        if(others.length)throw new Error("An unfinished folder transaction exists; resume or inspect journal "+others[0]+" before editing");
        const dir=checkedTransactionDir(root),journalFile=journalPath(root,plan.id);
        const backupDir=path.join(dir,"backup-"+plan.id);
        let journal:FolderJournal;
        if(existing){
            const current=readFolderProject(root);
            if(current.project.id!==existing.projectId)throw new Error("Folder transaction journal belongs to a different project");
            const expected=existing.changes.map(change=>change.path).sort();
            if(JSON.stringify(expected)!==JSON.stringify(changes.map(change=>change.path).sort()))throw new Error("Folder transaction journal does not match the reviewed plan");
            journal=existing;
        }else{
            // Validate the proposed poststate against all unchanged dependencies
            // before touching any file.
            const overrides:Record<string,string>={};
            for(const change of changes)overrides[change.path]=change.after;
            const prospective=readFolderProject(root,{textOverrides:overrides});
            const changed=mismatches(prospective.inputHashes,afterHashes);
            if(changed.length)throw new FolderEditConflict(changed);
            const current=readFolderProject(root);
            for(const change of changes){
                if(current.inputHashes[change.path]!==change.beforeSha256)throw new FolderEditConflict([change.path]);
            }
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
        const finalHashes=mismatches(readFolderProject(root).inputHashes,afterHashes);
        if(finalHashes.length)throw new FolderEditConflict(finalHashes);
        fs.rmSync(journalFile,{force:true});
        fs.rmSync(backupDir,{recursive:true,force:true});
        return result(writes===0&&!existing?"already-applied":"applied",writes,journal.projectId);
    });
}

/** Verify a previously issued receipt against the live project and report
 * exact divergent files without editing anything. */
export function verifyFolderEditReceipt(root:string,receipt:unknown) {
    const value=receipt as FolderReceipt;
    if(!value||value.version!==1||!hex(value.planId)||!value.postHashes||typeof value.postHashes!=="object")throw new Error("Invalid folder edit receipt");
    const actual=readFolderProject(root).inputHashes;
    const diverged=mismatches(actual,value.postHashes);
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

/** Select a verified local video through the existing single-file writer.
 * Selections may introduce/remove media dependencies, unlike a normal text
 * edit. Revalidate the actual prestate under the same lock and verify every
 * prospective dependency, including the selected digest, before replacing it. */
export function selectFolderVideo(root:string,episodeId:string,clipId:string,selection:{file:string;sha256:string;takeId?:string},expectedSelectionHash:string,expectedProjectId:string){
    if(!hex(expectedSelectionHash)||!hex(selection.sha256))throw Error("Invalid selection basis");
    const relative="episodes/"+episodeId+"/selections.json";
    if(!isEditableFolderSource(relative)||!/^media\/videos\//.test(selection.file))throw Error("Invalid selection target");
    return withFolderLock(root,"selection:"+clipId,()=>{
        const project=readFolderProject(root,{includeSourceFiles:true});
        if(project.project.id!==expectedProjectId||!Object.hasOwn(project.episodes,episodeId)||!Object.hasOwn(project.episodes[episodeId].prompts,clipId))throw Error("Selection target no longer exists");
        const old=project.episodes[episodeId].selections[clipId];
        if(old?.file===selection.file&&old.sha256===selection.sha256&&old.takeId===selection.takeId)return {writes:0};
        if(project.inputHashes[relative]!==expectedSelectionHash)throw new FolderEditConflict([relative]);
        const next=JSON.stringify({...project.episodes[episodeId].selections,[clipId]:selection},null,2)+"\n";
        const prospective=readFolderProject(root,{textOverrides:{[relative]:next}});
        for(const [file,digest] of Object.entries(project.inputHashes)){
            if(file!==relative&&Object.hasOwn(prospective.inputHashes,file)&&prospective.inputHashes[file]!==digest)throw new FolderEditConflict([file]);
        }
        if(prospective.inputHashes[selection.file]!==selection.sha256)throw Error("Selected media changed");
        replaceFolderSource(root,{path:relative,beforeSha256:expectedSelectionHash,after:next});
        return {writes:1};
    });
}
