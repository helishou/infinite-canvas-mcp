import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { initFolderProject, readFolderProject, hashFolderFile, resolveFolderPath, folderAssetRelativePath, isFolderId, type FolderAsset, type FolderShot, type FolderScene, type FolderClip, type FolderProject } from "@basketikun/canvas-agent/drama/folder-project";
import { resolveFolderReferences, type FolderClipReferences } from "@basketikun/canvas-agent/drama/folder-references";
import { folderExecutionHash, folderClipInput, appendFolderHistory, type FolderTake } from "@basketikun/canvas-agent/drama/folder-execution";
import { workspaceDefaultIdentityBinding } from "@basketikun/canvas-agent/drama/production-contract";
import { resolveProductionSubtitles } from "@basketikun/canvas-agent/drama/production-subtitles";
import { roleForPicturePurposes } from "@basketikun/canvas-agent/reference-contract";
import type { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";
import { readEpisodeCheckout } from "./episode-checkout.js";
import { readClipVideoVersions, listTakes } from "./clip-video-versions.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import { listStudioClipVideoModels } from "./studio-clip-video-models.js";
import { PipelineStore } from "./pipeline-store.js";

type Row=Record<string,any>;
type Media={storageKey:string;sha256:string;mimeType:string;bytes:number;file:string};
type Issue={episodeId?:string;clipId?:string;code?:string;message:string};
const rows=(v:unknown):Row[]=>Array.isArray(v)?v:[];
const digest=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const json=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
const stable=(id:string)=>/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)?id:"id-"+digest(id).slice(0,32);
const chapterFile=(chapter:{chapterIndex:number;id:string})=>"story/chapters/"+String(chapter.chapterIndex).padStart(6,"0")+"-"+stable(chapter.id)+".md";
const sourceFormat=(format:string):"novel"|"script"|"storyboard"=>format==="script"||format==="storyboard"?format:"novel";

/** Read the frozen migration archive only to recover original episode-to-chapter
 * ownership missing from older manifests. The live Markdown body is still the
 * authoritative editable source. No positional matching and no database access. */
export function recoverMigratedEpisodeSources(p:FolderProject,read:(file:string)=>{text:string;sha256:string}){
    const recovered:Record<string,{sourceText?:string;sourceFormat?:"novel"|"script"|"storyboard";sourceChapterFiles?:NonNullable<FolderProject["episodes"][string]["sourceChapterFiles"]>}>=Object.create(null);
    const missing=Object.values(p.episodes).filter(ep=>ep.legacyEpisodeId&&ep.sourceText===undefined&&ep.sourceChapterFiles===undefined);
    if(!missing.length||!p.project.legacyMigration)return recovered;
    try{
        const manifest=JSON.parse(read(projectFile).text),{receiptHash,...receipt}=manifest;
        if(manifest.formatVersion!==1||manifest.mode!=="independent-copy"||manifest.dramaId!==p.project.legacyDramaId||receiptHash!==folderExecutionHash(receipt)||!Array.isArray(manifest.episodeIds)||!manifest.files)return recovered;
        const archive=(file:string)=>{const row=read(file);if(row.sha256!==manifest.files[file])throw Error("Migration archive changed");return JSON.parse(row.text);};
        const chapters=archive(".canvas/migration/chapters.json");
        if(!Array.isArray(chapters))return recovered;
        for(const ep of missing){
            try{
                const original=archive(".canvas/migration/"+ep.id+"/episode.json");
                if(original.id!==ep.legacyEpisodeId||original.dramaId!==manifest.dramaId||!manifest.episodeIds.includes(original.id)||!Array.isArray(original.chapterIds))continue;
                if(!original.chapterIds.length){if(typeof original.sourceText==="string")recovered[ep.id]={sourceText:original.sourceText,sourceFormat:sourceFormat(original.sourceFormat)};continue;}
                const ids=new Set(original.chapterIds),bound=chapters.filter(ch=>ch.dramaId===manifest.dramaId&&ids.has(ch.id)).sort((a,b)=>a.chapterIndex-b.chapterIndex);
                if(bound.length!==ids.size||new Set(bound.map(ch=>ch.id)).size!==ids.size||bound.some(ch=>!Number.isInteger(ch.chapterIndex)||ch.chapterIndex<=0||!Object.hasOwn(p.inputHashes,chapterFile(ch))))continue;
                recovered[ep.id]={sourceChapterFiles:bound.map(ch=>({file:chapterFile(ch),no:ch.chapterIndex,title:ch.title||`第 ${ch.chapterIndex} 章`,sourceFormat:sourceFormat(ch.sourceFormat)}))};
            }catch{/* An unrelated episode or damaged archival receipt is never guessed. */}
        }
    }catch{/* No verified legacy source association is available. */}
    return recovered;
}
const normalizeName=(name:string)=>name.normalize("NFKC").trim().replace(/\s+/g," ").toLowerCase();
const reservedName=/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const fitId=(text:string,max:number)=>{const chars=Array.from(text.normalize("NFC"));if(chars.length>max)chars.length=max;return chars.join("").normalize("NFC").replace(/-+$/,"");};
/** A readable identity for one directory or file name. The name is reduced to
 * letters/digits and `-`, never a Windows device name, and shortened to `max`
 * code points without splitting surrogate pairs. A collision in `used` gets a
 * numeric suffix; anything that still cannot be a folder identity falls back
 * to the original hashed identity. Every returned value is recorded in `used`. */
function readableId(name:string,options:{fallback:string;used:Set<string>;max?:number}):string{
    const max=options.max??48,used=options.used,fallback=options.fallback;
    let base=fitId(name.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu,"-").replace(/^-+|-+$/g,""),max);
    if(reservedName.test(base))base=fitId("id-"+base,max);
    if(!isFolderId(base)){used.add(fallback.toLowerCase());return fallback;}
    let candidate=base;
    for(let n=2;used.has(candidate.toLowerCase())||!isFolderId(candidate);n++){
        const suffix="-"+n,head=fitId(base,max-suffix.length);
        candidate=head+suffix;
        if(!isFolderId(head)||!isFolderId(candidate)){used.add(fallback.toLowerCase());return fallback;}
    }
    used.add(candidate.toLowerCase());return candidate;
}
const kindLabels:Record<"character"|"scene"|"prop",string>={character:"角色",scene:"场景",prop:"道具"};
const extension:Record<string,string>={"image/png":"png","image/jpeg":"jpg","image/webp":"webp","video/mp4":"mp4","video/webm":"webm","audio/wav":"wav","audio/mpeg":"mp3"};
const projectFile="migration.json";
const recordId=(hash:string)=>hash.slice(0,8)+"-"+hash.slice(8,12)+"-4"+hash.slice(13,16)+"-8"+hash.slice(17,20)+"-"+hash.slice(20,32);
const cleanEpisodeTitle=(raw:string)=>{const original=String(raw??"").trim();let title=original.replace(/^[【\[(（]?\s*第\s*[0-9零〇一二三四五六七八九十百]+\s*(?:集|章|回)\s*[】\])）]?\s*[：:·\-—.]?\s*/u,"").replace(/^[（(]\s*[)）]\s*/u,"").trim();if(!title)title=original;return title;};
const pad2=(n:number)=>String(Math.max(0,Math.floor(n||0))).padStart(2,"0");
const pad6=(n:number)=>String(Math.max(0,Math.floor(n||0))).padStart(6,"0");
const subjectFallbackId=(episodeId:string,sub:Row,kind:FolderKind)=>{const e=sub.entityRef??{};const identity=e.ownerKind&&e.ownerId&&e.id?[e.ownerKind,e.ownerId,e.id]:["episode",episodeId,String(sub.id)];return "asset-"+folderExecutionHash([kind,...identity]).slice(0,32);};
type ImportedTake=FolderTake;
type FolderKind=FolderAsset["kind"];type PictureType="portrait"|"fullbody"|"main";type Purpose="identity"|"body"|"environment"|"prop";
type MappedPicture={r:Row;m:Media;type:PictureType};
/** What migration planned for one original Clip: the folder purpose and planned
 * asset identity of every original reference slot. Validation compares folder
 * resolution to this plan instead of re-deriving asset identities from Subjects. */
type ClipPlan={purposes:(Purpose|undefined)[];assets:(string|undefined)[]};
/** Folder purpose of each picture slot per asset kind; `legacyBindings` is keyed by them. */
const slotPurpose:Record<FolderKind,Record<PictureType,Purpose>>={character:{portrait:"identity",fullbody:"body",main:"identity"},scene:{portrait:"environment",fullbody:"environment",main:"environment"},prop:{portrait:"prop",fullbody:"prop",main:"prop"}};
const slotRole=(kind:FolderKind,purpose:Purpose)=>roleForPicturePurposes([purpose],kind==="scene"?"scene":kind==="prop"?"prop":"character_identity");
/** Folder assets only know character/scene/prop. Unanimous compiled roles say
 * how the original compiler actually used a Subject's Pictures (a scroll typed
 * as character but submitted as a prop stays a prop); otherwise legacy kinds
 * (animal, other) and Subjects missing from the registry follow their
 * authoritative entityRef, then the roles of the Pictures compiled for them. */
function folderKind(sub:Row|undefined,refs:Row[]):FolderKind{
    const category=(role:unknown):FolderKind|null=>role==="scene"?"scene":["prop","other","blocking","storyboard","keyframe"].includes(String(role))?"prop":["character_identity","character_turnaround"].includes(String(role))?"character":null;
    const categories=new Set(refs.map(r=>category(r.role)).filter((k):k is FolderKind=>k!==null));
    if(categories.size===1)return [...categories][0];
    if(sub?.kind==="character"||sub?.entityRef?.kind==="character")return "character";
    if(sub?.kind==="scene"||sub?.entityRef?.kind==="scene")return "scene";
    return "prop";
}
/** Picture slot from the role and purposes the original compiler produced.
 * The compiled role is authoritative; purposes only classify untagged legacy
 * references, falling back to their binding's provides. Any picture can fill a
 * prop slot. */
function pictureType(kind:FolderKind,r:Row,sub:Row|undefined):PictureType|null{
    if(sub?.synthesized===true||kind==="prop")return "main";
    const provides=rows(sub?.pictureBindings).find(b=>String(b.id)===String(r.pictureBindingId))?.provides;
    const purposes=(Array.isArray(r.picturePurpose)&&r.picturePurpose.length?r.picturePurpose:Array.isArray(provides)?provides:[]).map(String);
    const has=(...names:string[])=>purposes.some(p=>names.includes(p));
    if(kind==="scene")return r.role==="scene"||has("environment","scene")?"main":null;
    if(r.role==="character_turnaround")return "fullbody";
    if(r.role==="character_identity")return "portrait";
    if(has("body","clothing","wardrobe")&&!has("identity"))return "fullbody";
    return r.role==="other"||has("identity")||!purposes.length?"portrait":null;
}
/** Mirror of the folder resolver for one look: a lone full-body picture is the
 * identity, a full-body picture beside a portrait is the body slot. */
function lookPurposes(slots:Partial<Record<PictureType,MappedPicture>>,kind:FolderKind):Partial<Record<PictureType,Purpose>>{
    if(kind!=="character")return slots.main?{main:slotPurpose[kind].main}:{};
    if(slots.portrait)return {portrait:"identity",...(slots.fullbody?{fullbody:"body" as const}:{})};
    if(slots.main)return {main:"identity",...(slots.fullbody?{fullbody:"body" as const}:{})};
    return slots.fullbody?{fullbody:"identity"}:{};
}
/** Authored Prompt numbers the original compiler can no longer satisfy (a shared
 * picture is gone). The folder keeps the same Prompt and Picture set, so this stays
 * a warning; every other compile failure of the mapped folder blocks. */
function absentPictures(original:Row){
    const count=rows(original.references).length;
    return [...new Set([...String(original.prompt??"").matchAll(/<Picture\s*(\d+)>/gi)].map(m=>Number(m[1])))].filter(n=>n<1||n>count);
}
function folderInputProblem(project:ReturnType<typeof readFolderProject>,episodeId:string,clipId:string,original:Row,warnings:Issue[]):string|undefined{
    try{folderClipInput(project,episodeId,clipId);return undefined;}
    catch(error){const message=error instanceof Error?error.message:String(error),absent=absentPictures(original);
        if(/absent Picture/.test(message)&&absent.length){warnings.push({episodeId,clipId,message:"Authored prompt refers to absent Picture(s) "+absent.join(", ")+": the original compiles the same Picture set, so the Prompt is kept and folder execution flags it"});return undefined;}
        return message;}
}
/** Stable class per blocking message, checked by prefixes first and by the media
 * suffixes second. Every blocking entry carries one so a preview can be read by
 * class instead of one layer at a time. */
const issueClasses:ReadonlyArray<readonly [string,string]>=[
        ["PIPELINE_RUNNING","Original drama pipeline is running"],["PRODUCTION_JOB_RUNNING","Original production job is running"],["TASK_ACTIVE","Original task still active or uncertain"],
        ["EXPECTED_VIDEO","Expected archived video"],["DIRECTOR_SOURCE_MISSING","Director source missing"],["CLIP_MEMBERSHIP_MISMATCH","Clip membership count mismatch"],
        ["CLIP_BINDING_MISSING","Missing formal Clip binding or prompt"],["CLIP_DURATION_INVALID","Invalid Clip duration or empty membership"],["SHOT_MEMBERSHIP_MISSING","Shot membership missing"],
        ["CROSS_SCENE_CLIP","Cross-scene Clip needs explicit migration mapping"],["REFERENCE_TYPE_UNREPRESENTABLE","Reference type or identity not representable"],
        ["REFERENCE_PICTURE_UNAVAILABLE","Reference picture: missing, unsupported or changed"],["PICTURE_PURPOSE_UNMAPPABLE","Picture purpose set cannot be represented"],
        ["MULTIPLE_SCENE_PICTURES","Multiple scene pictures for one Subject"],["MULTIPLE_SCENE_REFERENCES","Multiple scene references in a shot"],["SHOT_IN_MULTIPLE_CLIPS","Shot belongs to multiple Clips"],
        ["PRESENTATION_UNSUPPORTED","Unsupported subject presentation"],["PICTURES_WITHOUT_SHOT","Pictures for "],["SHOT_NOT_MIGRATED","Not every original shot has a migrated membership"],
        ["CLIP_ORDER_CHANGED","Scene grouping would change original Clip order"],["IDENTITY_ORDER_UNPRESERVABLE","Actual Picture identity, order or role"],
        ["EXPLICIT_ORDER_FAILED","Explicit Picture order does not reproduce"],["FOLDER_VALIDATION_FAILED","Folder reference validation failed"],["PROSPECTIVE_FAILED","Prospective reference validation failed"],
];
const mediaSuffixes=[": missing archive key",": archive digest mismatch",": missing, unsupported or changed archived media"];
function issueClass(message:string){
    const hit=issueClasses.find(([,prefix])=>message.startsWith(prefix));
    if(hit)return hit[0];
    return mediaSuffixes.some(suffix=>message.endsWith(suffix))?"MEDIA_MISSING_OR_CHANGED":"OTHER";
}
const referenceSubjectKey=(r:Row)=>r.subjectId?String(r.subjectId):"picture:"+String(r.sha256);
const pictureName=(label:unknown,sha:string)=>{const text=String(label??"").trim();return text&&!/^<picture\s*\d+>$/i.test(text)?text:"参考图 "+sha.slice(0,8);};
function referenceIdentity(r:FolderClipReferences["references"][number],assets:Record<string,FolderAsset>){
    const bindings=assets[r.assetId]?.looks[r.lookId]?.legacyBindings as Record<string,string>|undefined;
    return [r.assetId,bindings?.[r.purpose]??null,r.sha256,r.purpose];
}
/** Expected identity derives from the original compiled reference and the
 * planned folder purpose/asset identity, never from the folder's own resolution. */
function expectedReferences(original:Row,plan:ClipPlan|undefined){
    const refs=rows(original.references);
    return refs.map((r,i)=>[plan?.assets?.[i]??null,r.pictureBindingId??null,r.sha256,plan?.purposes?.[i]??null]);
}
function exactReferences(row:FolderClipReferences,original:Row,plan:ClipPlan|undefined,assets:Record<string,FolderAsset>){
    return !row.issues.length&&folderExecutionHash(row.references.map(r=>referenceIdentity(r,assets)))===folderExecutionHash(expectedReferences(original,plan));
}
/** Recover only a unique permutation of already resolved, byte-identical formal
 * slots. No speculative alias, role conversion, or duplicate collapse. */
function exactOrder(row:FolderClipReferences,original:Row,plan:ClipPlan|undefined,assets:Record<string,FolderAsset>){
    const expected=expectedReferences(original,plan);
    if(row.issues.length||expected.length!==row.references.length)return null;
    const used=new Set<number>(),picked:FolderClipReferences["references"][number][]=[];
    for(const identity of expected){
        const matches=row.references.map((r,i)=>({r,i})).filter(({r})=>folderExecutionHash(referenceIdentity(r,assets))===folderExecutionHash(identity));
        if(matches.length!==1||used.has(matches[0].i))return null;
        used.add(matches[0].i);picked.push(matches[0].r);
    }
    if(!picked.length)return null;
    // Several archived looks of one asset fill the same slot; only their look tells them apart.
    const key=(r:FolderClipReferences["references"][number])=>JSON.stringify([r.assetId,r.purpose,[...r.shotIds].sort()]);
    const counts=new Map<string,number>();for(const r of picked)counts.set(key(r),(counts.get(key(r))??0)+1);
    return picked.map(r=>{const slot={assetId:r.assetId,purpose:r.purpose,shotIds:r.shotIds};return (counts.get(key(r))??0)>1?{...slot,lookId:r.lookId}:slot;});
}

function writeNew(root:string,file:string,value:string){
    const dest=path.join(root,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
    const fd=fs.openSync(dest,"wx",0o600);try{fs.writeFileSync(fd,value);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function syncDir(dir:string){if(process.platform==="win32")return;const fd=fs.openSync(dir,"r");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function verifyFolderFiles(root:string,files:Record<string,string>){
    for(const [file,sha] of Object.entries(files))if(hashFolderFile(root,file)!==sha)throw Error("Migration file digest mismatch: "+file);
}

/** Read one frozen project-wide SQLite snapshot, and compute exact media
 * digests. Unsupported creative mappings are reported, never guessed.
 * Only a new directory is published; no database project is changed. */
export class FolderMigrationService {
    constructor(private readonly db:BackendDatabase,private readonly production=new EpisodeProductionService(db)){}
    private collect(dramaId:string,episodeIds?:string[]){
        return withProjectRead(this.db.db,()=>{
            const drama=this.db.listCanvasFolders(dramaId)[0];
            if(!drama?.isDrama)throw Error("Drama not found");
            const all=this.db.listDramaEpisodes(dramaId),wanted=episodeIds??all.map(e=>e.id);
            if(!wanted.length||new Set(wanted).size!==wanted.length||wanted.some(id=>!all.some(e=>e.id===id)))throw Error("Invalid migration episode scope");
            const episodes=all.filter(e=>wanted.includes(e.id)),issues:Issue[]=[],warnings:Issue[]=[];
            const files:Record<string,string>=Object.create(null),media=new Map<string,Media>(),paths=new Map<string,string>(),assets=new Map<string,FolderAsset>(),takes:ImportedTake[]=[],incomplete=new Set<string>(),subjectMaps=new Map<string,ReadonlyMap<string,Row>>(),planMaps=new Map<string,ReadonlyMap<string,ClipPlan>>(),clipIdMaps=new Map<string,ReadonlyMap<string,string>>();
            const usedProjectIds=new Set<string>();
            const projectId=readableId(String(drama.name??""),{fallback:stable(drama.id),used:usedProjectIds,max:48});
            const projectEpisodes:string[]=[];
            const usedEpisodeIds=new Set<string>();
            const usedAssetIds=new Set<string>();
            const assetByNameKey=new Map<string,FolderAsset>();
            const nameOwnerKind=new Map<string,FolderKind>();
            const portableFiles=new Set<string>();
            const put=(file:string,v:unknown)=>{if(portableFiles.has(file.toLowerCase()))throw Error("Duplicate migration file "+file);portableFiles.add(file.toLowerCase());files[file]=typeof v==="string"?v:json(v);};
            // Historical receipts are evidence copied verbatim. Only media the
            // folder actively uses (current Pictures, selections, takes, formal
            // assets) fails closed on missing or changed bytes.
            const refMedia=(storageKey:unknown,expected:unknown,where:Issue,history=false):Media|undefined=>{
                const miss=(message:string)=>{(history?warnings:issues).push({...where,message});return undefined;};
                const stale=()=>miss(where.message+": missing, unsupported or changed archived media");
                if(typeof storageKey!=="string"||!storageKey)return miss(where.message+": missing archive key");
                const old=media.get(storageKey);
                if(old){if(expected&&old.sha256!==expected){if(!history)return miss(where.message+": archive digest mismatch");warnings.push({...where,message:where.message+": digest differs from the current archived bytes; receipt kept verbatim"});}return old;}
                const m=this.db.getMediaFile(storageKey),sha=m&&selectedVideoArchiveDigest(m);
                if(!m||!sha||!extension[m.mimeType])return stale();
                if(expected&&expected!==sha){if(!history)return stale();warnings.push({...where,message:where.message+": digest differs from the current archived bytes; receipt kept verbatim"});}
                const kind=m.mimeType.split("/")[0];
                const folder=kind==="video"?"videos":kind==="audio"?"audio":"images";
                const file="media/"+folder+"/"+sha+"."+extension[m.mimeType];
                const entry={storageKey,sha256:sha,mimeType:m.mimeType,bytes:m.bytes,file};media.set(storageKey,entry);paths.set(file,m.filePath);return entry;
            };
            const includeTake=(episodeId:string,clipId:string,storageKey:unknown,expected:unknown,origin:Row)=>{
                const m=refMedia(storageKey,expected,{episodeId,clipId,message:"Historical video"});
                if(!m)return undefined; if(!m.mimeType.startsWith("video/")){issues.push({episodeId,clipId,message:"Expected archived video"});return undefined;}
                const id=recordId(folderExecutionHash([episodeId,clipId,origin,m.storageKey,m.sha256]));
                const take:ImportedTake={version:1,kind:"take",id,projectId,episodeId,clipId,createdAt:String(origin.createdAt??""),file:m.file,sha256:m.sha256,source:"local",legacy:origin as FolderTake["legacy"]};
                if(!takes.some(t=>t.id===id))takes.push(take);
                return take;
            };
            const pipeline=new PipelineStore(this.db.db);
            if(pipeline.get(dramaId)?.status==="running")issues.push({message:"Original drama pipeline is running; pause it before preparing a migration"});
            for(const job of pipeline.listJobs(dramaId,["running"]))if(!job.episode_id||wanted.includes(job.episode_id))issues.push({episodeId:job.episode_id??undefined,message:"Original production job is running: "+job.id});
            const chapters=this.db.listSourceChapters(dramaId);
            put("story/outline.md",drama.outline??"");put("story/description.md",drama.description??"");
            put(".canvas/migration/drama.json",drama);put(".canvas/migration/chapters.json",chapters);
            const usedChapterIds=new Set<string>();
            const chapterPathById=new Map<string,string>();
            for(const chapter of chapters){
                const chapterTitle=String(chapter.title??"").trim()||`第${chapter.chapterIndex}章`;
                const chapterId=readableId(chapterTitle,{fallback:stable(chapter.id),used:usedChapterIds,max:80});
                const chapterPath="story/chapters/"+pad6(Number(chapter.chapterIndex)||0)+"-"+chapterId+".md";
                chapterPathById.set(String(chapter.id),chapterPath);
                put(chapterPath,chapter.body);
            }
            for(const ep of episodes){
                const epNum=Number(ep.episodeNumber)||0;
                const epTitleRaw=String(ep.title??"").trim();
                const epTitle=cleanEpisodeTitle(epTitleRaw);
                const epName=epTitle?`${pad2(epNum)}-${epTitle}`:pad2(epNum);
                const episodeId=readableId(epName,{fallback:stable(ep.id),used:usedEpisodeIds,max:80});
                const base="episodes/"+episodeId;
                projectEpisodes.push(episodeId);
                const snap=readEpisodeCheckout(this.production,ep.id),record=this.production.getForRead(ep.id);
                const modelAssignments=record.draft.director?listStudioClipVideoModels(this.production,ep.id).models:{};
                if(snap.owner.kind!=="episode"||snap.owner.id!==ep.id||snap.dramaId!==dramaId)throw Error("Migration checkout owner mismatch");
                put(".canvas/migration/"+episodeId+"/checkout.json",snap);
                put(".canvas/migration/"+episodeId+"/episode.json",ep);
                put(".canvas/migration/"+episodeId+"/production.json",record);
                if(ep.subtitleSrt)put(".canvas/migration/"+episodeId+"/subtitles.srt",ep.subtitleSrt);
                if(snap.canvasId){
                    const canvas=this.db.getCanvasProject(snap.canvasId);
                    if(canvas)put(".canvas/migration/"+episodeId+"/canvas.json",canvas);
                    for(let offset=0;;offset+=500){
                        const tasks=this.db.listTasks({projectId:snap.canvasId,limit:500,offset});
                        for(const task of tasks)if(["queued","running","awaiting_confirmation"].includes(task.status)||task.result?.engineSubmissionPending===true)issues.push({episodeId,message:"Original task still active or uncertain: "+task.id});
                        if(tasks.length<500)break;
                    }
                }
                const published=this.production.versions(ep.id);
                // Frozen release data stays in backup even if a historical
                // Director format cannot be opened in today's editor.
                const rawVersions=this.db.db.prepare("SELECT version,stage,snapshot_json,impact_json,created_at FROM episode_production_versions WHERE episode_id=? ORDER BY version").all(ep.id) as Row[];
                put(".canvas/migration/"+episodeId+"/versions.json",rawVersions.map(v=>({...v,snapshot_json:JSON.parse(v.snapshot_json),impact_json:JSON.parse(v.impact_json)})));
                const allVideoRows=this.db.db.prepare("SELECT * FROM clip_video_versions WHERE episode_id=? ORDER BY clip_id,version").all(ep.id) as Row[];
                put(".canvas/migration/"+episodeId+"/all-video-versions.json",allVideoRows);
                for(const v of allVideoRows)if(v.storage_key)refMedia(v.storage_key,v.sha256,{episodeId,message:"Archived version "+v.clip_id+"/"+v.version});
                if(snap.canvasId){
                    const allLogs:Row[]=[];
                    for(let offset=0;;offset+=500){
                        const page=this.db.listGenerationLogs({projectId:snap.canvasId,limit:500,offset});
                        allLogs.push(...page);if(page.length<500)break;
                    }
                    put(".canvas/migration/"+episodeId+"/all-generation-logs.json",allLogs);
                    for(const l of allLogs)for(const r of [...rows(l.outputs),...rows(l.references)])if(r.storageKey)refMedia(r.storageKey,r.sha256,{episodeId,message:"Historical archive "+l.id},true);
                }
                const releaseVideos=readClipVideoVersions(this.db,ep.id,published.map(v=>v.version));
                put(".canvas/migration/"+episodeId+"/release-selections.json",Object.fromEntries(releaseVideos));
                for(const [version,items] of releaseVideos)for(const item of items)if(item.storageKey)refMedia(item.storageKey,item.takeSha256,{episodeId,message:"Release "+version+" "+item.clipId});
                for(const release of rawVersions){
                    const final=JSON.parse(release.snapshot_json)?.director?.workflow?.finalResource;
                    if(final?.storageKey)refMedia(final.storageKey,final.sha256,{episodeId,message:"Historical final video v"+release.version});
                }
                const final=snap.finalResource as Row|null;
                if(final?.storageKey)refMedia(final.storageKey,final.sha256,{episodeId,message:"Current final video"});
                for(const [assetId,binding] of Object.entries(record.draft.director?.assets??{}))if(binding.storageKey)refMedia(binding.storageKey,binding.sha256,{episodeId,message:"Formal asset "+assetId});
                for(const [assetId,binding] of Object.entries(record.published?.director?.assets??{}))if(binding.storageKey)refMedia(binding.storageKey,binding.sha256,{episodeId,message:"Published asset "+assetId});
                const source=record.draft.director?.source,subjects=new Map(rows(source?.subject_registry).map(s=>[String(s.id),s]));
                const formalUtterances=rows(source?.utterances),subtitleLines=resolveProductionSubtitles(source).lines;
                const shotMap=new Map(snap.shots.map(s=>[String(s.id),s])),used=new Set<string>(),sceneMap=new Map<string,FolderScene>(),selections:Row=Object.create(null);
                const clipIdByTarget=new Map<string,string>();
                const usedClipIds=new Set<string>();
                snap.clips.forEach((clip,i)=>{
                    const clipId=readableId("clip-"+pad2(i+1),{fallback:stable(clip.targetId),used:usedClipIds,max:48});
                    clipIdByTarget.set(String(clip.targetId),clipId);
                });
                const sceneNameByKey=new Map<string,string>();
                for(const sc of rows(source?.script_scenes)){
                    const name=String(sc.scene_name??sc.name??"").trim(); if(!name)continue;
                    for(const k of [sc.scene_id,sc.id]){
                        const key=String(k??"").trim();
                        if(key&&!sceneNameByKey.has(key))sceneNameByKey.set(key,name);
                    }
                }
                const knownNames=new Set<string>();
                for(const n of [...rows(source?.character_registry),...rows(source?.scene_registry),...rows(source?.asset_plan)]){
                    const name=String((n as any).name??(n as any).asset_name??"").trim(); if(name)knownNames.add(normalizeName(name));
                }
                for(const s of rows(source?.subject_registry)){
                    const name=String((s as any).name??(s as any).display_name??"").trim(); if(name)knownNames.add(normalizeName(name));
                }
                // Legacy Subjects missing from the registry and Pictures without
                // any Subject become explicit folder assets with an exact identity,
                // so the post-copy comparison addresses them like registered Subjects.
                const effective=new Map(subjects),clipPlans=new Map<string,ClipPlan>(),subjectKinds=new Map<string,Set<FolderKind>>();let activeKey="",activeScene="";let sceneIndex=0;const usedSceneIds=new Set<string>();
                const noteKind=(key:string,kind:FolderKind)=>{const kinds=subjectKinds.get(key)??new Set<FolderKind>();kinds.add(kind);subjectKinds.set(key,kinds);};
                subjectMaps.set(episodeId,effective);planMaps.set(episodeId,clipPlans);clipIdMaps.set(episodeId,clipIdByTarget);
                const subjectFor=(r:Row)=>{const key=referenceSubjectKey(r),known=effective.get(key);if(known)return known;
                        const sub:Row=r.subjectId?{id:String(r.subjectId),kind:r.role==="scene"?"scene":["character_identity","character_turnaround"].includes(r.role)?"character":"prop",entityRef:{ownerKind:"episode",ownerId:episodeId,id:String(r.subjectId)},name:pictureName(r.label,String(r.sha256))}
                            :{id:key,synthesized:true,kind:r.role==="scene"?"scene":"prop",entityRef:{ownerKind:"migration",ownerId:"picture",id:String(r.sha256)},name:pictureName(r.label,String(r.sha256))};
                        effective.set(key,sub);return sub;};
                // Only the same proven node-selected default can become an
                // inherited folder look. Other selections stay per-shot.
                const candidates=new Map<string,{lookIds:Set<string>;refs:FolderShot["characters"][number][]}>();
                if(!source&&snap.clips.length)issues.push({episodeId,message:"Director source missing"});
                if(snap.clips.length!==snap.segments.length)issues.push({episodeId,message:"Clip membership count mismatch"});
                if(snap.archived)warnings.push({episodeId,message:"Archived episode copied as a separate folder; original archive status retained"});
                const labelPersonName=(raw:string)=>{const text=String(raw??"").trim();const m=text.match(/^([^·:：|/\\]+?)\s*[·:：|/\\]\s*.+$/);if(!m)return text;const head=m[1].trim();return head&&knownNames.has(normalizeName(head))?head:text;};
                const resolveAssetName=(sub:Row,kind:FolderKind)=>{
                        const entity=sub.entityRef??{};
                        const names=[...rows(source?.character_registry),...rows(source?.scene_registry),...rows(source?.asset_plan)];
                        const reg=names.find(n=>String(n.id??n.asset_id??n.entity_id)===String(entity.id));
                        let name=String(reg?.name??reg?.asset_name??sub.name??sub.display_name??sub.id??"").trim();
                        if(sub?.synthesized===true||String(sub?.id??"").startsWith("picture:"))name=labelPersonName(name);
                        if(!name)name=String(sub.id??kind);
                        const key=normalizeName(name);
                        const owner=nameOwnerKind.get(key);
                        let suffixed=false;
                        if(owner&&owner!==kind){name=name+"-"+kindLabels[kind];suffixed=true;}
                        return {name,suffixed,owner};
                };
                const ensureAsset=(sub:Row,kind:FolderKind,lookId:string,look:FolderAsset["looks"][string],slotType:PictureType)=>{
                        const entity=sub.entityRef??{};
                        const resolved=resolveAssetName(sub,kind);
                        const rawName=resolved.name;
                        const nameKey=kind+"/"+normalizeName(rawName);
                        let asset=assetByNameKey.get(nameKey);
                        if(!asset){
                                const assetId=readableId(rawName,{fallback:subjectFallbackId(episodeId,sub,kind),used:usedAssetIds,max:48});
                                const displayName=rawName;
                                asset={id:assetId,kind,name:displayName,defaultLook:lookId,looks:{},legacySubjectId:String(sub.id),legacyEntity:entity,legacySubjectIds:[String(sub.id)],legacyEntities:[entity]} as any;
                                assets.set(assetId,asset!);assetByNameKey.set(nameKey,asset!);nameOwnerKind.set(normalizeName(displayName),kind);
                                if(resolved.suffixed)warnings.push({episodeId,message:"同名不同类资产已拆分: "+displayName+" ("+kindLabels[resolved.owner as FolderKind]+" / "+kindLabels[kind]+")"});
                        }else{
                                if(asset.kind!==kind)throw Error("Conflicting migrated asset kind");
                                const ids=((asset as any).legacySubjectIds??=((asset as any).legacySubjectIds=[])) as string[];
                                if(!ids.includes(String(sub.id))){ids.push(String(sub.id));warnings.push({episodeId,message:"同名资产已合并: "+asset.name+" <- "+String(sub.id)});}
                                const ents=((asset as any).legacyEntities??=((asset as any).legacyEntities=[])) as any[];
                                const ekey=JSON.stringify(entity??{});
                                if(!ents.some((e:any)=>JSON.stringify(e??{})===ekey))ents.push(entity);
                        }
                        // look name
                        const baseLookName=slotType==="portrait"?"肖像":slotType==="fullbody"?"全身":"主图";
                        const namedLook={...look,name:(look as any).name||baseLookName} as any;
                        const existing=asset!.looks[lookId] as any;
                        if(existing){
                                if(folderExecutionHash({...existing,name:undefined})!==folderExecutionHash({...namedLook,name:undefined}))throw Error("Conflicting migrated asset look");
                                if(!existing.name)existing.name=namedLook.name;
                                return asset!;
                        }
                        const usedLookNames=new Set(Object.values(asset!.looks).map((l:any)=>String(l?.name??"")).filter(Boolean));
                        let lookName=namedLook.name||baseLookName,n=2;while(usedLookNames.has(lookName))lookName=baseLookName+"-"+(n++);
                        namedLook.name=lookName;
                        asset!.looks[lookId]=namedLook;return asset!;
                };
                for(const clip of snap.clips){
                    const clipId=clipIdByTarget.get(String(clip.targetId))??stable(clip.targetId),at={episodeId,clipId},planned=issues.length;
                    if(typeof clip.prompt!=="string"||!clip.prompt.trim()||clip.bindingStatus!=="resolved"||!clip.nodeId||!clip.segmentId||!clip.promptBasis){issues.push({...at,message:"Missing formal Clip binding or prompt"});continue;}
                    const errors=rows(clip.referenceIssues).filter(i=>i.severity==="error");
                    if(errors.length)warnings.push({...at,message:"Original reference validation reported errors; copied as-is: "+errors.map(i=>String(i.message)).join("; ").slice(0,300)});
                    if(!clip.shots.length||clip.duration>15||clip.duration<=0)issues.push({...at,message:"Invalid Clip duration or empty membership"});
                    const legacyShots=clip.shots.map(s=>shotMap.get(s.shotId));
                    if(legacyShots.some(s=>!s)){issues.push({...at,message:"Shot membership missing"});continue;}
                    const sceneIds=new Set(legacyShots.map(s=>String(s?.source_scene_id??s?.scene_id??"")));
                    if(sceneIds.size!==1){issues.push({...at,message:"Cross-scene Clip needs explicit migration mapping"});continue;}
                    // A narrative scene that recurs after another scene is split into contiguous
                    // runs so the flattened folder order equals the original Clip order.
                    const sceneKey=[...sceneIds][0]||"main";
                    const sceneDisplayName=sceneNameByKey.get(sceneKey)||sceneKey||"scene";
                    let sceneId=activeKey===sceneKey?activeScene:"";
                    if(!sceneId){
                        // first time we see this key in this episode? assign by first appearance index
                        // but if key appeared before as a different run, we need -rN
                        const existingIds=[...sceneMap.keys()];
                        const baseAssigned=(sceneMap as any).__baseByKey?.get?.(sceneKey) as string|undefined;
                        const sceneBase = baseAssigned ?? readableId(`${pad2(++sceneIndex)}-${sceneDisplayName}`,{fallback:stable(sceneKey),used:usedSceneIds,max:80});
                        if(!((sceneMap as any).__baseByKey)) (sceneMap as any).__baseByKey=new Map<string,string>();
                        if(!baseAssigned) (sceneMap as any).__baseByKey.set(sceneKey,sceneBase);
                        sceneId=sceneBase;
                        if(activeKey!==sceneKey&&sceneMap.has(sceneId)){let run=2;while(sceneMap.has(sceneBase+"-r"+run)||usedSceneIds.has((sceneBase+"-r"+run).toLowerCase()))run++;sceneId=sceneBase+"-r"+run;usedSceneIds.add(sceneId.toLowerCase());warnings.push({...at,message:"Narrative scene recurs after another scene; copied as separate scene run "+sceneId});}
                    }
                    activeKey=sceneKey;activeScene=sceneId;
                    const scene=sceneMap.get(sceneId)??{id:sceneId,shots:[],clips:[],legacySceneId:sceneKey};sceneMap.set(sceneId,scene);
                    // Model exactly the Pictures the original compiler produced for this Clip.
                    // Complex legacy keyframes, audio, motion and custom purposes remain in the
                    // backup; do not invent a lossy active mapping.
                    const refs=rows(clip.references),bySubject=new Map<string,Row[]>(),plan:(Purpose|undefined)[]=[],planAssets:(string|undefined)[]=[],roleNotes=new Map<string,number>(),noted=new Set<string>();
                        for(const [i,r] of refs.entries()){
                            if(r.mediaType!=="image"||!r.storageKey){issues.push({...at,message:"Reference type or identity not representable by current folder format: "+String(r.mediaType)+" "+String(r.storageKey??"")});continue;}
                            // The checkout records no digest when the archived bytes no longer match media_files.
                            if(!r.sha256){issues.push({...at,message:"Reference picture: missing, unsupported or changed archived media ("+r.storageKey+")"});continue;}
                            const sub=subjectFor(r),key=referenceSubjectKey(r);
                            if(!noted.has(key)){
                                noted.add(key);
                                if(!r.subjectId)warnings.push({...at,message:"Picture "+(r.ordinal??i+1)+" without a Subject is represented as a folder "+folderKind(sub,[r])+" asset: "+sub.name});
                                else if(sub!==subjects.get(key))warnings.push({...at,message:"Subject "+key+" has no registry entry; represented by its pictures"});
                                if(r.usage&&r.usage!=="reference")warnings.push({...at,message:"Picture "+(r.ordinal??i+1)+" usage "+r.usage+" is represented as an ordinary reference picture"});
                            }
                            const list=bySubject.get(key)??[];list.push(r);bySubject.set(key,list);
                    }
                    type Looks=Array<Partial<Record<PictureType,MappedPicture>>>;
// Looks follow the compiled Picture order. The folder resolver emits identity
// before body inside one look, so a portrait following a full-body picture starts a new look.
                    const planLooks=(kind:FolderKind,list:Row[],sub:Row):Looks=>{
                            const looks:Looks=[];let blocked=false;
                            for(const r of list){
                                    const type=pictureType(kind,r,sub),m=type?refMedia(r.storageKey,r.sha256,{...at,message:"Reference picture"}):undefined;
                                    if(!type||!m){issues.push({...at,message:"Picture purpose set cannot be represented without losing identity: "+String(r.role)+" "+JSON.stringify(r.picturePurpose??null)});blocked=true;continue;}
                                    let look=looks[looks.length-1];
                                    if(!look||look[type]||(type==="portrait"&&look.fullbody)){look={};looks.push(look);}
                                    look[type]={r,m,type};
                            }
                            if(blocked)return [];
                            for(const slots of looks)for(const [type,item] of Object.entries(slots) as [PictureType,MappedPicture][]){
                                    const purpose=lookPurposes(slots,kind)[type]!;plan[refs.indexOf(item.r)]=purpose;
                                    const role=slotRole(kind,purpose);
                                    if(role!==item.r.role){const k=String(item.r.role)+"→"+role;roleNotes.set(k,(roleNotes.get(k)??0)+1);}
                            }
                            return looks;
                    };
                    const attach=(sub:Row,kind:FolderKind,looks:Looks,entry:FolderShot,raw:Row)=>{
                            for(const slots of looks){
                                    const items=Object.values(slots) as MappedPicture[],purposes=lookPurposes(slots,kind);
                                    const lookId="look-"+folderExecutionHash(items.map(x=>[x.type,x.r.pictureBindingId??null,x.m.sha256])).slice(0,32);
                                    const slotType:PictureType = (slots as any).portrait?"portrait":(slots as any).fullbody?"fullbody":"main";
                                    // Asset image files are materialized as copies, and
                                    // exact digest verified against original media.
                                    const asset=ensureAsset(sub,kind,lookId,{...Object.fromEntries(items.map(x=>[x.type,x.m.sha256+"."+extension[x.m.mimeType]])),legacyBindings:Object.fromEntries(items.filter(x=>x.r.pictureBindingId).map(x=>[purposes[x.type],x.r.pictureBindingId]))},slotType);
                                    for(const x of items){paths.set(folderAssetRelativePath(asset)+"/"+x.m.sha256+"."+extension[x.m.mimeType],paths.get(x.m.file)!); planAssets[refs.indexOf(x.r)]=asset.id;}
                                    const ref={assetId:asset.id,lookId};
                                    if(kind==="scene"){if(looks.length>1)issues.push({...at,message:"Multiple scene pictures for one Subject cannot be represented in a shot"});if(entry.scene)issues.push({...at,message:"Multiple scene references in a shot"});else entry.scene=ref;}
                                    else if(kind==="character"){
                                            entry.characters.push({...ref,presentation:"visible"});
                                            const defaultUse=workspaceDefaultIdentityBinding(sub,raw);
                                            if("bindingId" in defaultUse&&items.length===1&&String(items[0].r.pictureBindingId)===defaultUse.bindingId){
                                                    const candidate=candidates.get(asset.id)??{lookIds:new Set<string>(),refs:[]};
                                                    candidate.lookIds.add(lookId);candidate.refs.push(entry.characters[entry.characters.length-1]);candidates.set(asset.id,candidate);
                                            }
                                    }else entry.props!.push(ref);
                            }
                    };
                    const folderShots:FolderShot[]=[],attached=new Set<string>();
                    for(const [idx,shot] of legacyShots.entries()){
                            const raw=shot!,shotId=stable(String(raw.id));
                            if(used.has(shotId)){issues.push({...at,message:"Shot belongs to multiple Clips"});continue;}used.add(shotId);
                            const entry:FolderShot={...raw,id:shotId,duration:clip.shots[idx].duration,characters:[],scene:undefined,props:[],legacyShotId:raw.id};
                            const ids=new Set(rows(raw.utterance_refs).map(r=>r.utteranceId));
                            const utterances=formalUtterances.filter(u=>ids.has(u.id)||String(u.start?.shotId??u.shot_id??"")===String(raw.id));
                            if(utterances.length)entry.subtitleUtterances=utterances.map(u=>{
                                    const lines=subtitleLines.filter(l=>l.utteranceId===u.id&&l.speaker);
                                    const names=[...new Set(lines.map(l=>l.speaker))];
                                    return {...u,...(!u.speakerName&&names.length===1?{speakerName:names[0]}:{})};
                            });
                            for(const usage of rows(raw.subject_usages)){
                                    const key=String(usage.subjectId),sub=effective.get(key),subjectRefs=bySubject.get(key)??[],kind=sub?folderKind(sub,subjectRefs):null;
                                    if(!sub||!kind){warnings.push({...at,message:"Subject "+key+" has no registry entry and no reference picture; omitted"});continue;}
                                    if(usage.presentation==="offscreen_voice"&&kind==="character"){const asset=ensureAsset(sub,"character","unpictured",{},"portrait");entry.characters.push({assetId:asset.id,lookId:"unpictured",presentation:"offscreen"});continue;}
                                    if(usage.presentation!=="visible"&&usage.presentation!=="state_context"){issues.push({...at,message:"Unsupported subject presentation: "+usage.presentation});continue;}
                                    if(!subjectRefs.length){if(usage.presentation==="visible")warnings.push({...at,message:"Visible Subject "+key+" has no reference picture in the original; no folder entry was created"});continue;}
                                // A scene environment is a visible background input in the original too;
                                // only other Subjects change meaning when their pictures are kept.
                                if(usage.presentation==="state_context"&&kind!=="scene")warnings.push({...at,message:"State-context Subject "+key+" carries pictures; represented as visible to keep them"});
                                    noteKind(key,kind);attach(sub,kind,planLooks(kind,subjectRefs,sub),entry,raw);attached.add(key);
                            }
                            folderShots.push(entry);
                    }
                    // Pictures whose Subject no shot declares still belong to this Clip's actual submission.
                    for(const [key,list] of bySubject){
                            if(attached.has(key))continue;
                            const sub=effective.get(key)!,first=folderShots[0];
                            if(!first){issues.push({...at,message:"Pictures for "+key+" have no shot to attach to"});continue;}
                            if(list[0].subjectId)warnings.push({...at,message:"Subject "+key+" has pictures but no visible shot usage; attached to the first shot"});
                            let kind=folderKind(sub,list);
                            if(kind==="scene"&&first.scene){kind="prop";warnings.push({...at,message:"Scene picture without a free scene slot is represented as a prop: "+String(sub.name??sub.id)});}
                            noteKind(key,kind);attach(sub,kind,planLooks(kind,list,sub),first,legacyShots[0]!);attached.add(key);
                    }
                    if(roleNotes.size)warnings.push({...at,message:"Picture roles normalized by the folder contract: "+[...roleNotes].map(([k,n])=>k+" ×"+n).join("; ")});
                    if(issues.length>planned)incomplete.add(episodeId+"\0"+clipId);
                    clipPlans.set(clipId,{purposes:plan,assets:planAssets});
                    scene.shots.push(...folderShots);scene.clips.push({id:clipId,shotIds:folderShots.map(s=>s.id),...(modelAssignments[clip.targetId]?{videoModel:modelAssignments[clip.targetId]}:{}),legacyTargetId:clip.targetId,legacyPhysicalClipId:clip.segmentId,legacyNodeId:clip.nodeId});
                    sceneMap.set(sceneId,scene);
                    put(base+"/prompts/"+clipId+".md",clip.prompt);
                    const logs:Row[]=[];
                    for(let offset=0;;offset+=500){
                        const page=this.db.listGenerationLogs({projectId:snap.canvasId!,nodeId:clip.nodeId,segmentId:clip.segmentId,limit:500,offset});
                        logs.push(...page);if(page.length<500)break;
                    }
                    const versions=listTakes(this.db,ep.id,clip.targetId,"video");
                    put(".canvas/migration/"+episodeId+"/clips/"+clipId+".json",{legacyTargetId:clip.targetId,legacySegmentId:clip.segmentId,logs,versions,selectedResult:clip.selectedResult});
                    for(const log of logs)for(const output of rows(log.outputs)){
                        if(!output.storageKey)continue;
                        const m=this.db.getMediaFile(output.storageKey);
                        if(m?.mimeType.startsWith("video/"))includeTake(episodeId,clipId,output.storageKey,output.sha256,{type:"generation",logId:log.id,taskId:log.runtimeTaskId,createdAt:log.createdAt});
                        else refMedia(output.storageKey,output.sha256,{...at,message:"Historical output"},true);
                    }
                    for(const log of logs)for(const r of rows(log.references))if(r.storageKey)refMedia(r.storageKey,r.sha256,{...at,message:"Historical reference"},true);
                    for(const v of versions)includeTake(episodeId,clipId,v.storage_key,v.sha256,{type:"take",version:v.version,taskId:v.source_task_id,createdAt:v.created_at});
                    for(const [version,items] of releaseVideos)for(const item of items.filter(i=>i.clipId===clip.targetId))includeTake(episodeId,clipId,item.storageKey,item.takeSha256,{type:"release",version,generationLogId:item.generationLogId,createdAt:published.find(v=>v.version===version)?.createdAt});
                    const selected=clip.selectedResult;
                    if(selected?.storageKey){
                        const t=includeTake(episodeId,clipId,selected.storageKey,selected.sha256,{type:"selected",generationLogId:selected.generationLogId,createdAt:ep.updatedAt,takeVersion:selected.takeVersion,inputOutdated:selected.inputOutdated,provenance:selected.provenance});
                        if(t){selections[clipId]={file:t.file,sha256:t.sha256,takeId:t.id,legacyInputOutdated:selected.inputOutdated};}
                    }
                }
                for(const [key,kinds] of subjectKinds)if(kinds.size>1)warnings.push({episodeId,message:"Subject "+key+" was compiled with different roles across Clips; represented as separate "+[...kinds].join("/")+" assets"});
                if(used.size!==snap.shots.length)issues.push({episodeId,message:"Not every original shot has a migrated membership"});
                if(folderExecutionHash([...sceneMap.values()].flatMap(s=>s.clips.map(c=>c.legacyTargetId)))!==folderExecutionHash(snap.clips.map(c=>c.targetId)))issues.push({episodeId,message:"Scene grouping would change original Clip order"});
                const cast:Record<string,{lookId:string}>=Object.create(null);
                for(const [assetId,candidate] of candidates){
                    if(candidate.lookIds.size!==1){
                        warnings.push({episodeId,message:"Node-selected identity has several archived looks; retaining explicit shot choices for "+assetId});continue;
                    }
                    cast[assetId]={lookId:[...candidate.lookIds][0]};
                    for(const ref of candidate.refs)delete ref.lookId;
                }
                // Preserve authored adjacent edges. A continuation enabled on the live
                // physical Clip but absent from the formal source is an explicit user
                // decision; promote it onto that edge instead of silently losing it.
                const boundaries=[...(record.draft.director?.boundaries??[])];
                const liveCanvas=snap.canvasId?this.db.getCanvasProject(snap.canvasId):null;
                for(const [i,clip] of snap.clips.entries()){
                        const physical=rows(liveCanvas?.nodes).find(n=>n.id===clip.nodeId);
                        const live=rows(physical?.metadata?.segments).find(s=>s.id===clip.segmentId),next=snap.clips[i+1];
                        if(live?.archived===true||live?.inputLocked===true){
                            const folderClip=[...sceneMap.values()].flatMap(scene=>scene.clips).find(row=>row.legacyTargetId===clip.targetId);
                            if(folderClip)Object.assign(folderClip,{...(live.archived===true?{archived:true,...(typeof live.archivedAt==="string"?{archivedAt:live.archivedAt}:{})}:{}),...(live.inputLocked===true?{inputLocked:true,...(typeof live.inputLockedAt==="string"?{inputLockedAt:live.inputLockedAt}:{})}:{})});
                        }
                        if(!live||!next)continue;
                        const flags={tailFrame:live.tailFrameContinuation===true,motionContext:live.motionContextEnabled===true,videoContinuation:live.videoContinuation===true};
                        const edge=boundaries.find(b=>b.from===clip.targetId&&b.to===next.targetId);
                        const missing=(["tailFrame","motionContext","videoContinuation"] as const).filter(k=>flags[k]&&!edge?.[k]);
                        if(!missing.length)continue;
                        if(edge){const at=boundaries.indexOf(edge);boundaries[at]={...edge,tailFrame:edge.tailFrame||flags.tailFrame,motionContext:edge.motionContext||flags.motionContext,videoContinuation:edge.videoContinuation||flags.videoContinuation||undefined};}
                        else boundaries.push({from:clip.targetId,to:next.targetId,...flags,reason:"Live physical Clip continuation flag migrated onto the formal adjacent edge"});
                        warnings.push({episodeId,clipId:clipIdByTarget.get(String(clip.targetId))??stable(clip.targetId),message:"Live physical Clip continuation was not in the formal source; promoted onto the adjacent edge: "+missing.join(", ")});
                }
                if(boundaries.some(b=>b.tailFrame||b.motionContext||b.videoContinuation))warnings.push({episodeId,message:"Continuation decisions preserved; folder execution cannot yet consume their dependent targets"});
                for(const [sceneId,scene] of sceneMap)put(base+"/scenes/"+sceneId+".json",scene);
                const boundChapters=chapters.filter(chapter=>ep.chapterIds.includes(chapter.id));
                if(boundChapters.length!==new Set(ep.chapterIds).size)warnings.push({episodeId,message:"Some original chapter identities could not be resolved; no positional chapter was substituted"});
                const originals=ep.chapterIds.length?{sourceChapterFiles:boundChapters.length===new Set(ep.chapterIds).size?boundChapters.map(chapter=>({file:chapterPathById.get(String(chapter.id))??chapterFile(chapter),no:chapter.chapterIndex,title:chapter.title||`第 ${chapter.chapterIndex} 章`,sourceFormat:sourceFormat(chapter.sourceFormat)})):[]}:{sourceText:ep.sourceText,sourceFormat:sourceFormat(ep.sourceFormat)};
                const mapClipId=(id:string)=>clipIdByTarget.get(String(id))??stable(id);
                put(base+"/episode.json",{...originals,id:episodeId,title:ep.title||episodeId,scenes:[...sceneMap.keys()],...(Object.keys(cast).length?{defaults:{cast}}:{}),...(record.draft.settings?.directingRules?{directingRules:record.draft.settings.directingRules}:{}),fps_num:source?.fps_num??24,fps_den:source?.fps_den??1,...(record.draft.director?{boundaries:boundaries.map(b=>({...b,from:mapClipId(b.from),to:mapClipId(b.to)}))}:{}),...(record.archivedAt?{archivedAt:record.archivedAt}:{}),legacyEpisodeId:ep.id,legacyEpisodeNumber:ep.episodeNumber,legacyRevision:snap.revision,legacyCheckout:snap.checkoutFingerprint});
                put(base+"/script.md",snap.originalText);
                put(base+"/selections.json",selections);
            }
            for(const asset of assets.values()){
                // Do not choose an unpictured offscreen placeholder as the default
                // when a verified visual look exists.
                if(asset.defaultLook==="unpictured")asset.defaultLook=Object.keys(asset.looks).find(k=>k!=="unpictured")??"unpictured";
                put(folderAssetRelativePath(asset)+"/asset.json",asset);
            }
            put("project.json",{formatVersion:1,id:projectId,title:drama.name,episodes:projectEpisodes,...(drama.productionPlan?.directingRules?{directingRules:drama.productionPlan.directingRules}:{}),legacyDramaId:drama.id,legacyMigration:true});
            const anticipated=Object.entries(files).filter(([k])=>k.endsWith("/asset.json"));
            // Preflight is read-only; ordering checks use the same resolver on
            // the prospective source and exact known media digests.
            const inputHashes=Object.fromEntries([...paths.keys()].map(f=>[f,path.basename(f).split(".")[0]]));
            const prospective={root:"",project:JSON.parse(files["project.json"]),assets:Object.fromEntries(anticipated.map(([,v])=>{const a=JSON.parse(v);return [a.id,a];})),episodes:Object.fromEntries(projectEpisodes.map(ep=>{
                const base="episodes/"+ep,manifest=JSON.parse(files[base+"/episode.json"]);
                const sceneRecords=Object.fromEntries(manifest.scenes.map((sc:string)=>[sc,JSON.parse(files[base+"/scenes/"+sc+".json"])]));
                return [ep,{...manifest,script:files[base+"/script.md"],sceneRecords,prompts:Object.fromEntries(Object.values(sceneRecords).flatMap((sc:any)=>sc.clips.map((c:any)=>[c.id,files[base+"/prompts/"+c.id+".md"]]))),selections:JSON.parse(files[base+"/selections.json"])}];
            })),inputHashes};
            // Report every independent problem class in one preview. A Clip whose own planning
            // reported an issue is skipped; every other Clip is resolved, compared and compiled
            // on its own, so one failing Clip never hides another Clip's class of problem and
            // each message carries its own context. Episode-wide findings (running tasks, changed
            // takes, grouping) never make a Clip's mapping unreliable and never skip this validation.
            const originals=new Map(projectEpisodes.map(episodeId=>{
                    const legacy=JSON.parse(files[".canvas/migration/"+episodeId+"/checkout.json"]);
                    const clipIds=clipIdMaps.get(episodeId)??new Map<string,string>();
                    return [episodeId,{clips:new Map<string,Row>(legacy.clips.map((c:Row)=>[clipIds.get(String(c.targetId))??stable(c.targetId),c])),plans:planMaps.get(episodeId)!}] as const;
            }));
            const changedScenes=new Map<string,{episodeId:string;sceneId:string}>();
            try{
                    for(const episodeId of projectEpisodes){
                            const ep=prospective.episodes[episodeId],evidence=originals.get(episodeId)!;
                            for(const sceneId of ep.scenes as string[])for(const clip of ep.sceneRecords[sceneId].clips as FolderClip[]){
                                    if(incomplete.has(episodeId+"\0"+clip.id))continue;
                                    const original=evidence.clips.get(clip.id),plan=evidence.plans?.get(clip.id);
                                    // One Clip at a time shares the real records, so an explicit order lands in the plan.
                                    const single:FolderProject={...prospective,project:{...prospective.project,episodes:[episodeId]},episodes:{[episodeId]:{...ep,scenes:[sceneId],sceneRecords:{[sceneId]:{...ep.sceneRecords[sceneId],clips:[clip]}}}}};
                                    const detail=(row:FolderClipReferences|undefined)=>row?.issues.length?" ("+row.issues.map(i=>i.code+": "+i.message).join("; ")+")":"";
                                    try{
                                            let row=resolveFolderReferences(single)[0];
                                            if(!row)throw Error("Clip did not resolve");
                                            if(row.issues.length||!original||!exactReferences(row,original,plan,prospective.assets)){
                                                const order=original&&exactOrder(row,original,plan,prospective.assets);
                                                if(!order){issues.push({episodeId,clipId:clip.id,message:"Actual Picture identity, order or role cannot be preserved by this folder mapping"+detail(row)});continue;}
                                                clip.pictureOrder=order;changedScenes.set("episodes/"+episodeId+"/scenes/"+sceneId+".json",{episodeId,sceneId});
                                                row=resolveFolderReferences(single)[0];
                                                if(!row||row.issues.length||!exactReferences(row,original,plan,prospective.assets)){issues.push({episodeId,clipId:clip.id,message:"Explicit Picture order does not reproduce the original Pictures"+detail(row)});continue;}
                                            }
                                            const failure=folderInputProblem(single,episodeId,clip.id,original!,warnings);
                                            if(failure)issues.push({episodeId,clipId:clip.id,message:"Folder reference validation failed: "+failure});
                                    }catch(error){issues.push({episodeId,clipId:clip.id,message:"Prospective reference validation failed: "+(error instanceof Error?error.message:String(error))});}
                            }
                    }
            }catch(error){issues.push({message:"Prospective reference validation failed: "+String(error)});}
            if(changedScenes.size){
                    prospective.project.formatVersion=2;
                    files["project.json"]=json(prospective.project);
                    for(const [key,{episodeId,sceneId}] of changedScenes)files[key]=json(prospective.episodes[episodeId].sceneRecords[sceneId]);
            }
            // A stable class per blocking message lets one preview group every problem class.
            for(const i of issues)i.code??=issueClass(i.message);
            const provenance={dramaId,episodeIds:wanted,episodes:projectEpisodes,files:Object.fromEntries(Object.entries(files).map(([f,v])=>[f,digest(v)])),media:[...media.values()],takes,issues,warnings};
            const planHash=folderExecutionHash(provenance);
            return {planHash,provenance,files,paths,issues,warnings,projectId,dramaId,takes,planMaps,clipIdMaps};
        });
    }
    preview(dramaId:string,episodeIds?:string[]){
        const p=this.collect(dramaId,episodeIds);
        // Blocking is already grouped by stable class: every independent problem
        // class appears in this one response instead of one layer per run.
        const blockingSummary:Record<string,number>={};
        for(const i of p.issues){const code=i.code??"OTHER";blockingSummary[code]=(blockingSummary[code]??0)+1;}
        return {planHash:p.planHash,dramaId,episodeIds:p.provenance.episodes,blocking:p.issues,blockingSummary,warnings:p.warnings,
            counts:{episodes:p.provenance.episodes.length,files:Object.keys(p.files).length,archiveMedia:p.provenance.media.length,physicalCopies:p.paths.size,takes:p.takes.length},mediaSubmitted:false,sourceUnchanged:true};
    }
    copy(dramaId:string,episodeIds:string[]|undefined,expectedHash:string,destination:string){
        if(!path.isAbsolute(destination))throw Error("Destination must be absolute");
        const root=path.resolve(destination),parent=path.dirname(root);
        if(fs.realpathSync(parent)!==parent||fs.lstatSync(root,{throwIfNoEntry:false}))throw Error("Migration destination must be a new directory under a real local parent");
        const plan=this.collect(dramaId,episodeIds);
        if(plan.planHash!==expectedHash)throw Error("Migration source changed; preview again");
        if(plan.issues.length)throw Error("Migration blocked: "+plan.issues.map(i=>(i.code?i.code+": ":"")+i.message).join("; "));
        const stage=path.join(parent,".canvas-migration-"+randomUUID());
        initFolderProject(stage,{id:plan.projectId,title:"Migration staging"});
        try{
            // The initializer's manifest is private staging only; publish the
            // real project manifest after its sources have been written.
            fs.renameSync(path.join(stage,"project.json"),path.join(stage,".canvas","initializer.json"));
            for(const [file,value] of Object.entries(plan.files))writeNew(stage,file,value);
            const expectedMedia=new Map(plan.provenance.media.map(m=>[m.file,m.sha256]));
            for(const [file,source] of plan.paths){
                const target=path.join(stage,file);fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);
                const expected=expectedMedia.get(file)??path.basename(file).split(".")[0];
                if(hashFolderFile(stage,file)!==expected)throw Error("Copied archive changed: "+file);
                // Windows FlushFileBuffers requires a writable handle even for an already copied file.
                const fd=fs.openSync(target,"r+");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
            }
            const loaded=readFolderProject(stage),resolved=resolveFolderReferences(loaded);
            // Verify the exact legacy slot ordering and membership, not just
            // file availability. Any difference fails closed.
            const flagged=new Set<string>();
            for(const row of resolved){
                const legacy=JSON.parse(plan.files[".canvas/migration/"+row.episodeId+"/checkout.json"]);
                const ep=loaded.episodes[row.episodeId],clip=ep.sceneRecords[row.sceneId].clips.find(c=>c.id===row.clipId)!;
                const original=legacy.clips.find((c:Row)=>c.targetId===clip.legacyTargetId);
                if(!original||!exactReferences(row,original,plan.planMaps.get(row.episodeId)?.get(row.clipId),loaded.assets))throw Error("Reference identity/order/role mismatch: "+row.episodeId+"/"+row.clipId);
                const failure=folderInputProblem(loaded,row.episodeId,row.clipId,original,[]);if(failure)throw Error("Folder reference validation failed: "+row.episodeId+"/"+row.clipId+": "+failure);
                if(absentPictures(original).length)flagged.add(row.episodeId+"/"+row.clipId);
            }
            for(const take of plan.takes){
                if(take.legacy?.type==="selected"&&!flagged.has(take.episodeId+"/"+take.clipId))take.legacy.folderBasis=folderExecutionHash(folderClipInput(loaded,take.episodeId,take.clipId));
                appendFolderHistory(loaded,take);
            }
            const allHashes:Record<string,string>={...plan.provenance.files};
            for(const file of plan.paths.keys())allHashes[file]=hashFolderFile(stage,file);
            for(const take of plan.takes){const relative=".canvas/history/"+take.episodeId+"/"+take.clipId+"/take-"+take.id+".json";allHashes[relative]=hashFolderFile(stage,relative);}
            const current=this.collect(dramaId,episodeIds);
            if(current.planHash!==plan.planHash)throw Error("Original project changed during copy; no folder published");
            const manifest={formatVersion:1,planHash:plan.planHash,dramaId,episodeIds:plan.provenance.episodeIds,files:allHashes,media:plan.provenance.media,legacyTakes:plan.takes,sourceUnchanged:true,mediaSubmitted:false,mode:"independent-copy"};
            writeNew(stage,projectFile,json({...manifest,receiptHash:folderExecutionHash(manifest)}));verifyFolderFiles(stage,allHashes);
            // No automatic database switch or delete. If the destination
            // became occupied, leave the staging tree intact for inspection.
            if(fs.lstatSync(root,{throwIfNoEntry:false}))throw Error("Destination became occupied");
            fs.renameSync(stage,root);syncDir(parent);
            return {directory:root,planHash:plan.planHash,episodeIds:manifest.episodeIds,files:Object.keys(allHashes).length,media:plan.provenance.media.length,takes:plan.takes.length,sourceUnchanged:true,mediaSubmitted:false};
        }catch(error){throw Error((error instanceof Error?error.message:String(error))+". Unpublished staging preserved at "+stage);}
    }
    verify(directory:string){
        const root=path.resolve(directory);
        const receiptPath=resolveFolderPath(root,projectFile);const stat=fs.lstatSync(receiptPath);if(stat.isSymbolicLink()||!stat.isFile())throw Error("Unsafe migration receipt");const manifest=JSON.parse(fs.readFileSync(receiptPath,"utf8"));
        if(manifest.formatVersion!==1||manifest.mode!=="independent-copy"||typeof manifest.dramaId!=="string"||!Array.isArray(manifest.episodeIds)||!manifest.files||typeof manifest.files!=="object")throw Error("Not a migration receipt");
        const {receiptHash,...receipt}=manifest;
        if(receiptHash!==folderExecutionHash(receipt))throw Error("Migration receipt digest mismatch");
        let folderValid=false;
        try{folderValid=readFolderProject(root).project.legacyDramaId===manifest.dramaId;}catch{/* still report changed source files */}
        const changed:string[]=[];
        for(const [file,sha] of Object.entries(manifest.files??{})){try{if(hashFolderFile(root,file)!==sha)changed.push(file);}catch{changed.push(file);}}
        const originalStillAvailable=!!this.db.listCanvasFolders(manifest.dramaId)[0]?.isDrama&&manifest.episodeIds.every((id:string)=>this.db.getDramaEpisode(id)?.dramaId===manifest.dramaId);
        let originalMatches=false;
        if(originalStillAvailable)try{originalMatches=this.collect(manifest.dramaId,manifest.episodeIds).planHash===manifest.planHash;}catch{/* original remains available but no longer comparable */}
        return {directory:root,originalDramaId:manifest.dramaId,originalEpisodeIds:manifest.episodeIds,originalMatches,folderValid,folderMatches:folderValid&&changed.length===0,changedFiles:changed,originalStillAvailable,mediaSubmitted:false,sourceUnchanged:true};
    }
}
