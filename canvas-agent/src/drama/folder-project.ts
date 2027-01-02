import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {directingRulesSchema} from "./directing-rules.js";
import {folderIdSchema,folderIdPathRegExp,folderPortablePart as portablePart} from "./folder-id.js";
export {folderIdPattern,isFolderId,folderIdSchema,folderIdPathRegExp} from "./folder-id.js";

const identifier = folderIdSchema;
const virtualPromptPath = folderIdPathRegExp("episodes\\/{id}\\/prompts\\/{id}\\.md");
const relativeFile = z.string().refine(value => value.split("/").every(portablePart), "Expected a portable relative path");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const title = z.string().min(1);
const videoSize=z.string().regex(/^[1-9]\d*x[1-9]\d*$/);
const castSchema = z.record(identifier, z.object({lookId:identifier}).passthrough());
const assetRef = z.object({assetId:identifier,lookId:identifier.optional()}).passthrough();
const lookSchema = z.object({
    portrait:relativeFile.optional(),fullbody:relativeFile.optional(),main:relativeFile.optional(),
    description:z.string().optional(),
}).passthrough();
export const folderProjectSchema = z.object({formatVersion:z.union([z.literal(1),z.literal(2)]),id:identifier,title,episodes:z.array(identifier),retiredEpisodes:z.array(z.object({id:identifier,title,position:z.number().int().nonnegative(),operationId:digest,retiredAt:z.string()}).strict()).optional(),episodeMembershipReceipts:z.record(identifier,z.object({action:z.enum(["retire","restore"]),operationId:digest}).strict()).optional(),videoModel:z.string().trim().min(1).optional(),videoSize:videoSize.optional(),directingRules:directingRulesSchema.optional()}).passthrough();
export const folderAssetSchema = z.object({
    id:identifier,name:title,kind:z.enum(["character","scene","prop"]),defaultLook:identifier,
    looks:z.record(identifier,lookSchema),
}).passthrough();
export const folderShotSchema = z.object({
    id:identifier,duration:z.number().finite().positive().max(15),
    characters:z.array(assetRef.extend({presentation:z.enum(["visible","offscreen"])})),
    scene:assetRef.optional(),props:z.array(assetRef).optional(),
}).passthrough();
// A logical slot orders resolved references without freezing an inherited look.
// The asset, purpose and contributing stable shots must identify exactly one
// live Picture. Version 2 prevents older readers silently ignoring the order.
// `lookId` is only needed when one asset contributes several Pictures with the
// same purpose to the same shots (two archived looks of one character).
const pictureOrderSlot=z.object({assetId:identifier,purpose:z.enum(["identity","body","environment","prop"]),shotIds:z.array(identifier).min(1),lookId:identifier.optional()}).strict();
export const folderClipSchema = z.object({id:identifier,shotIds:z.array(identifier).min(1),videoSize:videoSize.optional(),videoModel:z.string().trim().min(1).optional(),cast:castSchema.optional(),pictureOrder:z.array(pictureOrderSlot).min(1).optional(),archived:z.boolean().optional(),archivedAt:z.string().optional(),inputLocked:z.boolean().optional(),inputLockedAt:z.string().optional()}).passthrough();
export const folderSceneSchema = z.object({
    id:identifier,cast:castSchema.optional(),shots:z.array(folderShotSchema),clips:z.array(folderClipSchema),
}).passthrough();
export const folderBoundarySchema=z.object({from:identifier,to:identifier,tailFrame:z.boolean(),motionContext:z.boolean(),videoContinuation:z.boolean().optional(),reason:z.string()}).strict();
const canvasPosition=z.object({x:z.number().finite().min(-1e6).max(1e6),y:z.number().finite().min(-1e6).max(1e6)}).strict();
export const folderEpisodeSchema = z.object({
    canvasLayout:z.object({version:z.literal(1),positions:z.record(z.string().min(1),canvasPosition)}).passthrough().optional(),
    id:identifier,title,scenes:z.array(identifier),
    archivedAt:z.string().min(1).optional(),archiveOperationId:digest.optional(),
    splitHistory:z.record(identifier,z.object({episodeId:identifier,records:z.record(z.string().regex(/^(?:attempt|take)-[a-f0-9-]{36}$/),digest)}).strict()).optional(),
    sourceFormat:z.enum(["novel","script","storyboard"]).optional(),
    sourceText:z.string().optional(),
    sourceChapterFiles:z.array(z.object({file:relativeFile.refine(file=>/^story\/chapters\/[^/]+\.md$/.test(file)),no:z.number().int().positive(),title,sourceFormat:z.enum(["novel","script","storyboard"])}).strict()).optional(),
    directingRules:directingRulesSchema.optional(),
    boundaries:z.array(folderBoundarySchema).optional(),
    fps_num:z.number().int().positive().optional(),fps_den:z.number().int().positive().optional(),
    defaults:z.object({cast:castSchema.optional(),videoModel:z.string().trim().min(1).optional(),videoSize:videoSize.optional()}).passthrough().optional(),
}).passthrough();
export const folderSelectionsSchema = z.record(identifier,z.object({file:relativeFile,sha256:digest.optional(),takeId:z.string().uuid().optional()}).passthrough());
export type FolderProjectManifest = z.infer<typeof folderProjectSchema>;
export type FolderAsset = z.infer<typeof folderAssetSchema>;
export type FolderLook = z.infer<typeof lookSchema>;
export type FolderShot = z.infer<typeof folderShotSchema>;
export type FolderClip = z.infer<typeof folderClipSchema>;
export type FolderScene = z.infer<typeof folderSceneSchema>;
export type FolderEpisode = z.infer<typeof folderEpisodeSchema> & {
    script:string;
    sceneRecords:Record<string,FolderScene>;
    prompts:Record<string,string>;
    selections:z.infer<typeof folderSelectionsSchema>;
};
export type FolderProject = {
    root:string;
    project:FolderProjectManifest;
    assets:Record<string,FolderAsset>;
    episodes:Record<string,FolderEpisode>;
    inputHashes:Record<string,string>;
    /** Exact decoded authoring sources, captured together with their input hashes. */
    sourceFiles?:Record<string,string>;
};
export function folderClipArchived(project:FolderProject,episodeId:string,clipId:string):boolean {
    const ep=project.episodes[episodeId];
    return Boolean(ep?.scenes.some(id=>ep.sceneRecords[id].clips.some(c=>c.id===clipId&&c.archived===true)));
}
/** The portable authoring source owns overrides; a request may explicitly override them. */
export function folderSavedVideoModel(project:FolderProject,episodeId:string,clipId:string):string|undefined {
    const ep=project.episodes[episodeId];
    const clip=ep&&ep.scenes.flatMap(id=>ep.sceneRecords[id].clips).find(row=>row.id===clipId);
    if(!clip)throw Error("Unknown folder Clip: "+episodeId+"/"+clipId);
    return clip.videoModel??ep.defaults?.videoModel??project.project.videoModel;
}
export function folderSavedVideoSize(project:FolderProject,episodeId:string,clipId:string):string|undefined {
    const ep=project.episodes[episodeId];
    const clip=ep&&ep.scenes.flatMap(id=>ep.sceneRecords[id].clips).find(row=>row.id===clipId);
    if(!clip)throw Error("Unknown folder Clip: "+episodeId+"/"+clipId);
    return clip.videoSize??ep.defaults?.videoSize??project.project.videoSize;
}
export type FolderIssue = {code:string;path:string;message:string};
export class FolderValidationError extends Error {
    constructor(public readonly issues:FolderIssue[]) {
        super(issues.map(i => i.path + ": " + i.message).join("\n"));
        this.name = "FolderValidationError";
    }
}
function fail(code:string,relative:string,message:string):never {
    throw new FolderValidationError([{code,path:relative,message}]);
}
function rootPath(root:string) {
    const absolute=path.resolve(root);
    const st=fs.lstatSync(absolute,{throwIfNoEntry:false});
    if(!st||!st.isDirectory()||st.isSymbolicLink())fail("INVALID_ROOT",".","Project root must be an existing non-symlink directory");
    return absolute;
}
/** Existing regular files only. Reject links, traversal and Windows-incompatible paths at every component. */
function resolveEntry(root:string,relative:string,directory:boolean) {
    if(!relativeFile.safeParse(relative).success)fail("UNSAFE_PATH",relative,"Expected a portable relative path");
    let current=rootPath(root);
    const parts=relative.split("/");
    for(const [i,part] of parts.entries()){
        current=path.join(current,part);
        const st=fs.lstatSync(current,{throwIfNoEntry:false});
        if(!st)fail("MISSING_FILE",relative,"Required file or directory is missing");
        if(st.isSymbolicLink())fail("UNSAFE_PATH",relative,"Symbolic links are not supported");
        if((directory||i<parts.length-1)?!st.isDirectory():!st.isFile())fail("UNSAFE_PATH",relative,"Unexpected file type");
    }
    return current;
}
export const resolveFolderPath=(root:string,relative:string)=>resolveEntry(root,relative,false);
const sha=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
/** Stream large portable videos rather than retaining them in memory. */
export function hashFolderFile(root:string,relative:string):string {
    const absolute=resolveFolderPath(root,relative);
    const fd=fs.openSync(absolute,"r");
    try{
        const before=fs.fstatSync(fd),hasher=createHash("sha256"),buffer=Buffer.allocUnsafe(256*1024);
        for(let read;(read=fs.readSync(fd,buffer,0,buffer.length,null))>0;)hasher.update(buffer.subarray(0,read));
        const after=fs.fstatSync(fd),live=fs.statSync(resolveFolderPath(root,relative));
        const basis=(stat:fs.Stats)=>[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(":");
        if(basis(before)!==basis(after)||basis(after)!==basis(live))fail("MEDIA_CHANGED",relative,"Media changed while hashing; retry the read");
        return hasher.digest("hex");
    }finally{fs.closeSync(fd);}
}
const kinds={character:"characters",scene:"scenes",prop:"props"} as const;
export const folderAssetRelativePath=(asset:Pick<FolderAsset,"kind"|"id">)=>"assets/"+kinds[asset.kind]+"/"+asset.id;
const map=<T>():Record<string,T>=>Object.create(null);
const own=<T>(values:Record<string,T>,key:string):T|undefined=>Object.hasOwn(values,key)?values[key]:undefined;
function unique(ids:string[],file:string) {
    const seen=new Set<string>();
    for(const id of ids){const key=id.toLowerCase();if(seen.has(key))fail("DUPLICATE_ID",file,"Duplicate or differing-case identity: "+id);seen.add(key);}
}
export type FolderSourceText={text:string;sha256:string};
type FolderReadOptions={sourceText?:(root:string,relative:string)=>FolderSourceText;textOverrides?:Readonly<Record<string,string>>;allowMissingPromptOverrides?:readonly string[];structuralRecoveryId?:string;ordinaryRecoveryId?:string;includeSourceFiles?:boolean;mediaHash?:(root:string,relative:string)=>string};
function folderTransactionReadFence(root:string,options?:FolderReadOptions):string {
    const relative=".canvas/transactions",transactions=path.join(root,relative);
    const parent=fs.lstatSync(path.join(root,".canvas"),{throwIfNoEntry:false});
    if(!parent)return "absent";
    if(!parent.isDirectory()||parent.isSymbolicLink())fail("UNSAFE_PATH",".canvas","Unsafe transaction directory");
    const stat=fs.lstatSync(transactions,{throwIfNoEntry:false,bigint:true});
    if(!stat)return "absent";
    if(!stat.isDirectory()||stat.isSymbolicLink())fail("UNSAFE_PATH",relative,"Unsafe transaction directory");
    // Directory metadata changes when a writer creates/removes its journal or
    // publishes atomic journal records, including a complete transaction
    // occurring during a long read. A second fence prevents exposing a mixed
    // snapshot even if that writer finishes before the final check.
    const epoch=[stat.dev,stat.ino,stat.mtimeNs,stat.ctimeNs].join(":");
    for(const name of fs.readdirSync(transactions)){
        if(!/^journal-[a-f0-9]{64}\.json$/.test(name))continue;
        const file=path.join(transactions,name),entry=fs.lstatSync(file,{throwIfNoEntry:false});
        if(!entry)continue;
        if(!entry.isFile()||entry.isSymbolicLink())fail("UNSAFE_PATH",relative+"/"+name,"Unsafe transaction journal");
        let journal:unknown;
        try{journal=JSON.parse(fs.readFileSync(file,"utf8"));}catch(err){if((err as NodeJS.ErrnoException).code==="ENOENT")continue;throw err;}
        const structural=(journal as {kind?:string})?.kind==="structural";
        const ownId=structural?options?.structuralRecoveryId:options?.ordinaryRecoveryId;
        if(name==="journal-"+ownId+".json")continue;
        fail(structural?"STRUCTURAL_RECOVERY_REQUIRED":"EDIT_RECOVERY_REQUIRED",relative+"/"+name,"Resume the original "+(structural?"structural":"folder")+" edit plan before reading the project");
    }
    return epoch;
}
export function readFolderProject(root:string,options?:FolderReadOptions):FolderProject {
    root=rootPath(root);
    const transactionEpoch=folderTransactionReadFence(root,options);
    const sourceFiles=map<string>();
    const inputHashes=map<string>(),overrides=new Set(Object.keys(options?.textOverrides??{}));
    const readText=(relative:string)=>{
        const overridden=overrides.delete(relative);
        let file:string;
        if(overridden&&options?.allowMissingPromptOverrides?.includes(relative)){
            if(!virtualPromptPath.test(relative)||!relativeFile.safeParse(relative).success)fail("UNSAFE_PATH",relative,"Only explicitly named new prompt files may be virtual");
            const parent=resolveEntry(root,relative.slice(0,relative.lastIndexOf("/")),true);
            file=path.join(parent,relative.slice(relative.lastIndexOf("/")+1));
            const stat=fs.lstatSync(file,{throwIfNoEntry:false});
            if(stat&&(!stat.isFile()||stat.isSymbolicLink()))fail("UNSAFE_PATH",relative,"Unexpected virtual prompt destination");
        }else file=resolveFolderPath(root,relative);
        if(!overridden&&options?.sourceText){
            const cached=options.sourceText(root,relative);
            inputHashes[relative]=cached.sha256;
            if(options.includeSourceFiles)sourceFiles[relative]=cached.text;
            return cached.text;
        }
        const bytes=overridden?Buffer.from(options!.textOverrides![relative],"utf8"):fs.readFileSync(file);
        inputHashes[relative]=sha(bytes);
        try{
            const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
            if(options?.includeSourceFiles)sourceFiles[relative]=text;
            return text;
        }
        catch{return fail("INVALID_UTF8",relative,"Expected UTF-8 text");}
    };
    const parse=<T>(relative:string,schema:z.ZodType<T>):T=>{
        const text=readText(relative);
        let raw:unknown;
        try{raw=JSON.parse(text);}catch{return fail("INVALID_JSON",relative,"Invalid JSON; correct the file without overwriting other project content");}
        const result=schema.safeParse(raw);
        if(!result.success)throw new FolderValidationError(result.error.issues.map(issue=>({code:"INVALID_SCHEMA",path:relative+(issue.path.length?"#"+issue.path.join("."):""),message:issue.message})));
        return result.data;
    };
    const media=(relative:string)=>{
        if(!Object.hasOwn(inputHashes,relative))inputHashes[relative]=(options?.mediaHash??hashFolderFile)(root,relative);
        return inputHashes[relative];
    };
    const project=parse("project.json",folderProjectSchema);
    // Story docs are part of the same portable authoring root, not a
    // second database or generic arbitrary file browser. Read Markdown only.
    const storyRoot=resolveEntry(root,"story",true);
    const visitStory=(directory:string,relative:string)=>{
        for(const entry of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
            const name=relative+"/"+entry.name;
            if(entry.isSymbolicLink())fail("UNSAFE_PATH",name,"Symbolic links are not supported");
            if(entry.isDirectory())visitStory(resolveEntry(root,name,true),name);
            else if(entry.isFile()&&entry.name.toLowerCase().endsWith(".md"))readText(name);
        }
    };
    visitStory(storyRoot,"story");

    unique([...project.episodes,...(project.retiredEpisodes??[]).map(row=>row.id)],"project.json");
    const assets=map<FolderAsset>(),episodes=map<FolderEpisode>();
    const ids:string[]=[];
    for(const kind of ["character","scene","prop"] as const){
        const base="assets/"+kinds[kind];
        const dir=resolveEntry(root,base,true);
        for(const item of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
            if(item.isSymbolicLink())fail("UNSAFE_PATH",base+"/"+item.name,"Symbolic links are not supported");
            if(!item.isDirectory())continue;
            const file=base+"/"+item.name+"/asset.json";
            if(!identifier.safeParse(item.name).success)fail("INVALID_ID",file,"Asset directory must be a stable ID");
            const asset=parse(file,folderAssetSchema);
            if(asset.id!==item.name||asset.kind!==kind)fail("IDENTITY_MISMATCH",file,"Asset identity or kind differs from its directory");
            ids.push(asset.id);unique(ids,file);
            unique(Object.keys(asset.looks),file);
            if(!own(asset.looks,asset.defaultLook))fail("MISSING_LOOK",file,"Default look does not exist: "+asset.defaultLook);
            for(const look of Object.values(asset.looks)){
                for(const picture of [look.portrait,look.fullbody,look.main])if(picture)media(folderAssetRelativePath(asset)+"/"+picture);
            }
            assets[asset.id]=asset;
        }
    }
    // One asset per name and kind: the same character, scene or prop is one asset
    // with several looks, never same-name siblings that only differ by a suffix.
    const named=map<string>();
    for(const asset of Object.values(assets)){
        const file="assets/"+kinds[asset.kind]+"/"+asset.id,key=asset.kind+"/"+asset.name.normalize("NFKC").trim().replace(/\s+/g," ").toLowerCase(),first=own(named,key);
        if(first)fail("DUPLICATE_NAME",file,"Two "+asset.kind+" assets share the name "+asset.name+": "+first+" and "+file+"; keep one asset and give the other pictures to it as looks");
        named[key]=file;
    }
    const verifyAsset=(id:string,file:string,kind?:FolderAsset["kind"],lookId?:string)=>{
        const asset=own(assets,id);
        if(!asset)fail("MISSING_ASSET",file,"Unknown asset: "+id);
        if(kind&&asset.kind!==kind)fail("ASSET_KIND_MISMATCH",file,"Incorrect kind for asset: "+id);
        if(lookId&&!own(asset.looks,lookId))fail("MISSING_LOOK",file,"Unknown look: "+id+"/"+lookId);
        return asset;
    };
    const verifyCast=(cast:Record<string,{lookId:string}>|undefined,file:string)=>{
        for(const [id,override] of Object.entries(cast??{}))verifyAsset(id,file,"character",override.lookId);
    };
    for(const id of project.episodes){
        const base="episodes/"+id,manifestFile=base+"/episode.json";
        const episode=parse(manifestFile,folderEpisodeSchema);
        if(episode.id!==id)fail("IDENTITY_MISMATCH",manifestFile,"Episode directory must match its stable ID");
        unique(episode.scenes,manifestFile);
        if(episode.sourceChapterFiles!==undefined){
            unique(episode.sourceChapterFiles.map(ch=>ch.file),manifestFile);
            unique(episode.sourceChapterFiles.map(ch=>String(ch.no)),manifestFile);
            if(episode.sourceText!==undefined&&episode.sourceChapterFiles.length)fail("AMBIGUOUS_ORIGINAL",manifestFile,"Use either one original text or bound chapter files, not both");
            for(const chapter of episode.sourceChapterFiles)if(!Object.hasOwn(inputHashes,chapter.file))fail("MISSING_CHAPTER",manifestFile,"Bound source chapter is missing: "+chapter.file);
        }
        verifyCast(episode.defaults?.cast,manifestFile);
        const script=readText(base+"/script.md");
        const sceneRecords=map<FolderScene>(),prompts=map<string>(),shotIds:string[]=[],clipIds:string[]=[];
        for(const sceneId of episode.scenes){
            const file=base+"/scenes/"+sceneId+".json",scene=parse(file,folderSceneSchema);
            if(scene.id!==sceneId)fail("IDENTITY_MISMATCH",file,"Scene identity differs from its manifest");
            verifyCast(scene.cast,file);
            const shots=map<FolderShot>();
            for(const shot of scene.shots){
                shotIds.push(shot.id);unique(shotIds,file);shots[shot.id]=shot;
                for(const ref of shot.characters)verifyAsset(ref.assetId,file,"character",ref.lookId);
                if(shot.scene)verifyAsset(shot.scene.assetId,file,"scene",shot.scene.lookId);
                for(const ref of shot.props??[])verifyAsset(ref.assetId,file,"prop",ref.lookId);
            }
            const used=new Set<string>();
            for(const clip of scene.clips){
                clipIds.push(clip.id);unique(clipIds,file);
                verifyCast(clip.cast,file);unique(clip.shotIds,file);
                if(clip.pictureOrder){
                    if(project.formatVersion!==2)fail("PICTURE_ORDER_VERSION",file,"Explicit Picture order requires formatVersion 2");
                    const selectors=new Set<string>();
                    for(const slot of clip.pictureOrder){
                        verifyAsset(slot.assetId,file);unique(slot.shotIds,file);
                        if(slot.shotIds.some(id=>!clip.shotIds.includes(id)))fail("PICTURE_ORDER_SCOPE",file,"Picture order refers to a shot outside its Clip");
                        // Several archived looks of one asset may fill the same purpose in the same shots.
                        const selector=JSON.stringify([slot.assetId,slot.purpose,[...slot.shotIds].sort(),slot.lookId??null]);
                        if(selectors.has(selector))fail("PICTURE_ORDER_DUPLICATE",file,"Duplicate Picture order selector");
                        selectors.add(selector);
                    }
                }
                let duration=0;
                for(const shotId of clip.shotIds){
                    const shot=own(shots,shotId);
                    if(!shot)fail("UNKNOWN_SHOT",file,"Clip references a shot outside its scene: "+shotId);
                    if(used.has(shotId))fail("DUPLICATE_SHOT_MEMBERSHIP",file,"Shot belongs to several Clips: "+shotId);
                    used.add(shotId);duration+=shot.duration;
                }
                if(duration>15+1e-8)fail("CLIP_DURATION",file,"Clip exceeds 15 seconds: "+clip.id);
                prompts[clip.id]=readText(base+"/prompts/"+clip.id+".md");
            }
            if(used.size!==scene.shots.length)fail("UNASSIGNED_SHOT",file,"Every authored shot must belong to a Clip");
            sceneRecords[sceneId]=scene;
        }
        const selections=parse(base+"/selections.json",folderSelectionsSchema);
        for(const [clipId,selection] of Object.entries(selections)){
            if(!Object.hasOwn(prompts,clipId))fail("UNKNOWN_CLIP",base+"/selections.json","Selection points to an unknown Clip: "+clipId);
            const hash=media(selection.file);
            if(selection.sha256&&hash!==selection.sha256)fail("MEDIA_HASH_MISMATCH",selection.file,"Selected media does not match the recorded digest");
        }
        episodes[id]={...episode,script,sceneRecords,prompts,selections};
    }
    if(overrides.size)fail("INVALID_OVERRIDE",[...overrides][0],"Override does not name a consumed editable text file");
    if(folderTransactionReadFence(root,options)!==transactionEpoch)
        fail("FOLDER_READ_CHANGED",".canvas/transactions","A cooperating folder writer changed the project during this read; retry the read");
    return {root,project,assets,episodes,inputHashes,...(options?.includeSourceFiles?{sourceFiles}:{})};
}
export function validateFolderProject(root:string):{valid:boolean;issues:FolderIssue[]} {
    try{readFolderProject(root);return {valid:true,issues:[]};}
    catch(err){return {valid:false,issues:err instanceof FolderValidationError?err.issues:[{code:"READ_FAILED",path:".",message:err instanceof Error?err.message:String(err)}]};}
}
export function folderAgentsDocument() {
    return [
        "# 工程操作说明",
        "",
        "- 工程类型：文件工程，离线创作源；格式版本与剧目身份见 `project.json`。分集身份以稳定 ID 为准，不按集数或标题推断。",
        "- 正式创作文件：`story/`、`assets/characters|scenes|props/<id>/asset.json`、`episodes/<episodeId>/episode.json`、`script.md`、`scenes/*.json`、`prompts/*.md`、`selections.json`、`media/`。",
        "- 直接编辑：剧本、镜头正文、提示词、资产清单与选片记录；普通正文编辑不得改身份字段与显式 `pictureOrder`。",
        "- 批量改绑与多文件修改：先 `canvas edit preview DIR --plan FILE` 预览影响，再 `canvas edit apply DIR --plan FILE --edit-only` 一次提交，最后 `canvas edit verify DIR` 核对回执；造型/场景改绑可用 `canvas refs preview/apply`、`scene-preview/scene-apply`、`compare`、`pin/inherit`。",
        "- 查询入口：`canvas capabilities DIR`、`canvas project inspect DIR [--episode ID | --asset ID | --issues]`、`canvas project doctor DIR`、`canvas generate plan DIR --episode ID`、`canvas refs explain DIR --episode ID --clip ID`、`canvas refs audit DIR --episode ID`。",
        "- 校验与边界：编辑后运行 `canvas project doctor DIR` 并按需 `refs audit`；编辑不授权生成，生成、选片与交付是独立显式授权。不要为通过检查而删除历史或清空绑定。",
        "- 编辑后验证：`canvas project validate DIR --offline`，按需再用 `refs audit` / `refs explain` 核对引用来源。",
        "- 生成与交付：编辑不触发生成；显式执行走 `canvas folder preview/batch-preview/batch-run --execution-only`，交付走 `canvas folder handoff`。",
        "- 引用优先级：shot > clip > scene > episode > asset；画外音不绑人物图；历史选片与归档媒体在编辑中保留。",
        "",
    ].join("\n");
}
export function initFolderProject(root:string,input:{id?:string;title:string}) {
    const project=folderProjectSchema.parse({formatVersion:1,id:input.id??randomUUID(),title:input.title,episodes:[]});
    const absolute=path.resolve(root);
    if(fs.lstatSync(absolute,{throwIfNoEntry:false}))fail("ROOT_EXISTS",".","Project directory already exists; preserve its contents");
    fs.mkdirSync(absolute,{mode:0o700});
    const dirs=["story","assets/characters","assets/scenes","assets/props","episodes","media/videos","media/audio","media/previews","media/final","exports",".canvas/history",".canvas/transactions",".canvas/cache"];
    for(const dir of dirs)fs.mkdirSync(path.join(absolute,dir),{recursive:true,mode:0o700});
    const write=(name:string,value:string)=>fs.writeFileSync(path.join(absolute,name),value,{flag:"wx",mode:0o600});
    write("README.md","# "+project.title+"\n\nFolder project (format 1). Edit story, assets and stable episode files offline. Validate before production. No generation is triggered by editing.\n");
    write("AGENTS.md",folderAgentsDocument());
    // Publish the root manifest last so an interrupted initialization is never read as a complete project.
    write("project.json",JSON.stringify(project,null,2)+"\n");
    return {root:absolute,project};
}
