import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { initFolderProject, readFolderProject, hashFolderFile, resolveFolderPath, folderAssetRelativePath, type FolderAsset, type FolderShot, type FolderScene } from "@basketikun/canvas-agent/drama/folder-project";
import { resolveFolderReferences, type FolderClipReferences } from "@basketikun/canvas-agent/drama/folder-references";
import { folderExecutionHash, folderClipInput, appendFolderHistory, type FolderTake } from "@basketikun/canvas-agent/drama/folder-execution";
import { resolveSubjectPictureBindingIds, workspaceDefaultIdentityBinding } from "@basketikun/canvas-agent/drama/production-contract";
import { resolveProductionSubtitles } from "@basketikun/canvas-agent/drama/production-subtitles";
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
type Issue={episodeId?:string;clipId?:string;message:string};
const rows=(v:unknown):Row[]=>Array.isArray(v)?v:[];
const digest=(v:string|Buffer)=>createHash("sha256").update(v).digest("hex");
const json=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
const stable=(id:string)=>/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)?id:"id-"+digest(id).slice(0,32);
const extension:Record<string,string>={"image/png":"png","image/jpeg":"jpg","image/webp":"webp","video/mp4":"mp4","video/webm":"webm","audio/wav":"wav","audio/mpeg":"mp3"};
const projectFile="migration.json";
const recordId=(hash:string)=>hash.slice(0,8)+"-"+hash.slice(8,12)+"-4"+hash.slice(13,16)+"-8"+hash.slice(17,20)+"-"+hash.slice(20,32);
type ImportedTake=FolderTake;
function subjectAssetId(episodeId:string,sub:Row){
    const e=sub.entityRef??{};
    const identity=e.ownerKind&&e.ownerId&&e.id?[e.ownerKind,e.ownerId,e.id]:["episode",episodeId,String(sub.id)];
    return "asset-"+folderExecutionHash([sub.kind,...identity]).slice(0,32);
}
function referenceIdentity(r:FolderClipReferences["references"][number],assets:Record<string,FolderAsset>){
    const look=assets[r.assetId]?.looks[r.lookId];
    const bindings=look?.legacyBindings as Record<string,string>|undefined;
    return [r.assetId,bindings?.[r.purpose],r.sha256,r.role];
}
function expectedReferences(row:FolderClipReferences,original:Row,subjects:Map<string,Row>){
    return (original.references??[]).map((r:Row)=>{
        const sub=subjects.get(String(r.subjectId));
        return [sub?subjectAssetId(row.episodeId,sub):null,r.pictureBindingId,r.sha256,r.role];
    });
}
function exactReferences(row:FolderClipReferences,original:Row,subjects:Map<string,Row>,assets:Record<string,FolderAsset>){
    return !row.issues.length&&folderExecutionHash(row.references.map(r=>referenceIdentity(r,assets)))===folderExecutionHash(expectedReferences(row,original,subjects));
}
/** Recover only a unique permutation of already resolved, byte-identical formal
 * slots. No speculative alias, role conversion, or duplicate collapse. */
function exactOrder(row:FolderClipReferences,original:Row,subjects:Map<string,Row>,assets:Record<string,FolderAsset>){
    const expected=expectedReferences(row,original,subjects);
    if(row.issues.length||expected.length!==row.references.length)return null;
    const used=new Set<number>(),selected=[];
    for(const identity of expected){
        const matches=row.references.map((r,i)=>({r,i})).filter(({r})=>folderExecutionHash(referenceIdentity(r,assets))===folderExecutionHash(identity));
        if(matches.length!==1||used.has(matches[0].i))return null;
        used.add(matches[0].i);const r=matches[0].r;
        selected.push({assetId:r.assetId,purpose:r.purpose,shotIds:r.shotIds});
    }
    return selected.length?selected:null;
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
            const files:Record<string,string>=Object.create(null),media=new Map<string,Media>(),paths=new Map<string,string>(),assets=new Map<string,FolderAsset>(),takes:ImportedTake[]=[];
            const projectId=stable(drama.id),projectEpisodes:string[]=[];
            const portableFiles=new Set<string>();
            const put=(file:string,v:unknown)=>{if(portableFiles.has(file.toLowerCase()))throw Error("Duplicate migration file "+file);portableFiles.add(file.toLowerCase());files[file]=typeof v==="string"?v:json(v);};
            const refMedia=(storageKey:unknown,expected:unknown,where:Issue):Media|undefined=>{
                if(typeof storageKey!=="string"||!storageKey){issues.push({...where,message:where.message+": missing archive key"});return;}
                const old=media.get(storageKey);
                if(old){if(expected&&old.sha256!==expected){issues.push({...where,message:where.message+": archive digest mismatch"});return;}return old;}
                const m=this.db.getMediaFile(storageKey),sha=m&&selectedVideoArchiveDigest(m);
                if(!m||!sha||!extension[m.mimeType]||expected&&expected!==sha){issues.push({...where,message:where.message+": missing, unsupported or changed archived media"});return;}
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
            for(const chapter of chapters)put("story/chapters/"+String(chapter.chapterIndex).padStart(6,"0")+"-"+stable(chapter.id)+".md",chapter.body);
            for(const ep of episodes){
                const episodeId=stable(ep.id),base="episodes/"+episodeId;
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
                    for(const l of allLogs)for(const r of [...rows(l.outputs),...rows(l.references)])if(r.storageKey)refMedia(r.storageKey,r.sha256,{episodeId,message:"Historical archive "+l.id});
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
                // Only the same proven node-selected default can become an
                // inherited folder look. Other selections stay per-shot.
                const candidates=new Map<string,{lookIds:Set<string>;refs:FolderShot["characters"][number][]}>();
                if(!source&&snap.clips.length)issues.push({episodeId,message:"Director source missing"});
                if(snap.clips.length!==snap.segments.length)issues.push({episodeId,message:"Clip membership count mismatch"});
                if(snap.archived)warnings.push({episodeId,message:"Archived episode copied as a separate folder; original archive status retained"});
                const ensureAsset=(sub:Row,lookId:string,look:FolderAsset["looks"][string])=>{
                    const kind=sub.kind;
                    if(!["character","scene","prop"].includes(kind))throw Error("Unsupported subject kind");
                    // Scope by source owner+stable Subject identity; cross-episode
                    // reuse only when the authoritative entityRef is identical.
                    const entity=sub.entityRef??{};
                    const assetId=subjectAssetId(episodeId,sub);
                    let asset=assets.get(assetId);
                    if(!asset){
                        const names=[...rows(source?.character_registry),...rows(source?.scene_registry),...rows(source?.asset_plan)];
                        const name=names.find(n=>String(n.id??n.asset_id)===String(entity.id))?.name??sub.name??sub.display_name??sub.id;
                        asset={id:assetId,kind,name:String(name),defaultLook:lookId,looks:{},legacySubjectId:String(sub.id),legacyEntity:entity};
                        assets.set(assetId,asset);
                    }
                    if(asset.looks[lookId]&&folderExecutionHash(asset.looks[lookId])!==folderExecutionHash(look))throw Error("Conflicting migrated asset look");
                    asset.looks[lookId]=look;return asset;
                };
                for(const clip of snap.clips){
                    const clipId=stable(clip.targetId),at={episodeId,clipId};
                    if(typeof clip.prompt!=="string"||!clip.prompt.trim()||clip.bindingStatus!=="resolved"||!clip.nodeId||!clip.segmentId||!clip.promptBasis){issues.push({...at,message:"Missing formal Clip binding or prompt"});continue;}
                    if(clip.referenceIssues?.some(i=>i.severity==="error"))issues.push({...at,message:"Original reference validation has errors"});
                    if(!clip.shots.length||clip.duration>15||clip.duration<=0)issues.push({...at,message:"Invalid Clip duration or empty membership"});
                    const legacyShots=clip.shots.map(s=>shotMap.get(s.shotId));
                    if(legacyShots.some(s=>!s)){issues.push({...at,message:"Shot membership missing"});continue;}
                    const sceneIds=new Set(legacyShots.map(s=>String(s?.source_scene_id??s?.scene_id??"")));
                    if(sceneIds.size!==1){issues.push({...at,message:"Cross-scene Clip needs explicit migration mapping"});continue;}
                    const sceneKey=[...sceneIds][0]||"main",sceneId=stable(sceneKey),scene=sceneMap.get(sceneId)??{id:sceneId,shots:[],clips:[],legacySceneId:sceneKey};
                    // Match exactly the already resolved actual Picture slots.
                    // Complex legacy keyframes, audio, motion and custom purposes
                    // remain in the backup; do not invent a lossy active mapping.
                    const refs=clip.references??[];
                    if(refs.some(r=>r.mediaType!=="image"||r.usage!=="reference"||!r.subjectId||!r.pictureBindingId||!r.sha256))issues.push({...at,message:"Reference type or identity not representable by current folder format"});
                    const bySubject=new Map<string,typeof refs>();
                    for(const r of refs){const list=bySubject.get(String(r.subjectId))??[];list.push(r);bySubject.set(String(r.subjectId),list);}
                    const folderShots:FolderShot[]=[];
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
                            const subject=subjects.get(String(usage.subjectId));
                            if(!subject||!["character","scene","prop"].includes(subject.kind)){issues.push({...at,message:"Unknown Subject identity"});continue;}
                            const presentation=usage.presentation;
                            if(presentation==="offscreen_voice"&&subject.kind==="character"){
                                const asset=ensureAsset(subject,"unpictured",{});entry.characters.push({assetId:asset.id,lookId:"unpictured",presentation:"offscreen"});continue;
                            }
                            const selected=resolveSubjectPictureBindingIds(subject,usage);
                            if(presentation!=="visible"){
                                if(presentation!=="state_context"){issues.push({...at,message:"Unsupported subject presentation: "+presentation});continue;}
                                if(selected.issues.length){issues.push({...at,message:"State context cannot be mapped: "+selected.issues.join("; ")});continue;}
                                if(!selected.bindingIds.length)continue;
                                if(subject.kind!=="scene"){issues.push({...at,message:"Non-scene state-context pictures not representable as visible folder subjects"});continue;}
                            }
                            const selectedIds=selected.bindingIds;
                            const resolved=(bySubject.get(String(subject.id))??[]).filter(r=>selectedIds.includes(String(r.pictureBindingId)));
                            if(selected.issues.length||!resolved.length||resolved.length!==selectedIds.length){issues.push({...at,message:"Subject picture binding cannot be matched to exact current slots"});continue;}
                            const mapped=resolved.map(r=>{
                                const role=r.role,purposes=r.picturePurpose??[];
                                const type=subject.kind==="character"?(role==="character_identity"&&purposes.includes("identity")?"portrait":role==="character_turnaround"&&purposes.includes("body")?"fullbody":null):
                                    subject.kind==="scene"&&role==="scene"?"main":subject.kind==="prop"&&role==="prop"?"main":null;
                                const m=refMedia(r.storageKey,r.sha256,{...at,message:"Reference picture"});
                                return {r,type,m};
                            });
                            if(mapped.some(r=>!r.type||!r.m)||new Set(mapped.map(r=>r.type)).size!==mapped.length||subject.kind==="character"&&!mapped.some(r=>r.type==="portrait")){issues.push({...at,message:"Picture purpose set cannot be represented without losing identity"});continue;}
                            const lookId="look-"+folderExecutionHash(mapped.map(r=>[r.type,r.r.pictureBindingId,r.m!.sha256])).slice(0,32);
                            // Asset image files are materialized as copies, and
                            // exact digest verified against original media.
                            const asset=ensureAsset(subject,lookId,{...Object.fromEntries(mapped.map(r=>[r.type!,r.m!.sha256+"."+extension[r.m!.mimeType]])),legacyBindings:Object.fromEntries(mapped.map(r=>[r.type==="portrait"?"identity":r.type==="fullbody"?"body":subject.kind==="scene"?"environment":"prop",r.r.pictureBindingId]))});
                            for(const r of mapped)paths.set(folderAssetRelativePath(asset)+"/"+r.m!.sha256+"."+extension[r.m!.mimeType],paths.get(r.m!.file)!);
                            const ref={assetId:asset.id,lookId};
                            if(subject.kind==="character"){
                                const character={...ref,presentation:"visible" as const};
                                entry.characters.push(character);
                                const defaultUse=workspaceDefaultIdentityBinding(subject,raw);
                                if("bindingId" in defaultUse&&mapped.length===1&&mapped[0].r.pictureBindingId===defaultUse.bindingId){
                                    const candidate=candidates.get(asset.id)??{lookIds:new Set<string>(),refs:[]};
                                    candidate.lookIds.add(lookId);candidate.refs.push(character);candidates.set(asset.id,candidate);
                                }
                            }
                            else if(subject.kind==="scene"){if(entry.scene)issues.push({...at,message:"Multiple scene references in a shot"});else entry.scene=ref;}
                            else entry.props!.push(ref);
                        }
                        folderShots.push(entry);
                    }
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
                        else refMedia(output.storageKey,output.sha256,{...at,message:"Historical output"});
                    }
                    for(const log of logs)for(const r of rows(log.references))if(r.storageKey)refMedia(r.storageKey,r.sha256,{...at,message:"Historical reference"});
                    for(const v of versions)includeTake(episodeId,clipId,v.storage_key,v.sha256,{type:"take",version:v.version,taskId:v.source_task_id,createdAt:v.created_at});
                    for(const [version,items] of releaseVideos)for(const item of items.filter(i=>i.clipId===clip.targetId))includeTake(episodeId,clipId,item.storageKey,item.takeSha256,{type:"release",version,generationLogId:item.generationLogId,createdAt:published.find(v=>v.version===version)?.createdAt});
                    const selected=clip.selectedResult;
                    if(selected?.storageKey){
                        const t=includeTake(episodeId,clipId,selected.storageKey,selected.sha256,{type:"selected",generationLogId:selected.generationLogId,createdAt:ep.updatedAt,takeVersion:selected.takeVersion,inputOutdated:selected.inputOutdated,provenance:selected.provenance});
                        if(t){selections[clipId]={file:t.file,sha256:t.sha256,takeId:t.id,legacyInputOutdated:selected.inputOutdated};}
                    }
                }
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
                // Preserve authored adjacent edges. Report rather than guessing
                // if the live physical Clip enables a continuation not recorded
                // in the formal source. Such a copy must not silently lose it.
                const boundaries=record.draft.director?.boundaries??[];
                const liveCanvas=snap.canvasId?this.db.getCanvasProject(snap.canvasId):null;
                for(const [i,clip] of snap.clips.entries()){
                    const physical=rows(liveCanvas?.nodes).find(n=>n.id===clip.nodeId);
                    const live=rows(physical?.metadata?.segments).find(s=>s.id===clip.segmentId);
                    const edge=boundaries.find(b=>b.from===clip.targetId&&b.to===snap.clips[i+1]?.targetId);
                    if(live&&((live.tailFrameContinuation===true&&!edge?.tailFrame)||(live.motionContextEnabled===true&&!edge?.motionContext)||(live.videoContinuation===true&&!edge?.videoContinuation)))
                        issues.push({episodeId,clipId:stable(clip.targetId),message:"Live continuation is not represented by the formal adjacent edge; reconcile before migration"});
                }
                if(boundaries.some(b=>b.tailFrame||b.motionContext||b.videoContinuation))warnings.push({episodeId,message:"Continuation decisions preserved; folder execution cannot yet consume their dependent targets"});
                for(const [sceneId,scene] of sceneMap)put(base+"/scenes/"+sceneId+".json",scene);
                put(base+"/episode.json",{id:episodeId,title:ep.title||episodeId,scenes:[...sceneMap.keys()],...(Object.keys(cast).length?{defaults:{cast}}:{}),...(record.draft.settings?.directingRules?{directingRules:record.draft.settings.directingRules}:{}),fps_num:source?.fps_num??24,fps_den:source?.fps_den??1,...(record.draft.director?{boundaries:boundaries.map(b=>({...b,from:stable(b.from),to:stable(b.to)}))}:{}),legacyEpisodeId:ep.id,legacyEpisodeNumber:ep.episodeNumber,legacyRevision:snap.revision,legacyCheckout:snap.checkoutFingerprint});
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
            if(!issues.length)try{
                const originals=new Map(projectEpisodes.map(episodeId=>{
                    const legacy=JSON.parse(files[".canvas/migration/"+episodeId+"/checkout.json"]);
                    const source=JSON.parse(files[".canvas/migration/"+episodeId+"/production.json"]).draft.director?.source;
                    return [episodeId,{clips:new Map<string,Row>(legacy.clips.map((c:Row)=>[stable(c.targetId),c])),subjects:new Map(rows(source?.subject_registry).map(s=>[String(s.id),s]))}] as const;
                }));
                const changedScenes=new Set<string>();
                for(const row of resolveFolderReferences(prospective)){
                    const evidence=originals.get(row.episodeId)!,original=evidence.clips.get(row.clipId);
                    if(original&&exactReferences(row,original,evidence.subjects,prospective.assets))continue;
                    const order=original&&exactOrder(row,original,evidence.subjects,prospective.assets);
                    if(!order){issues.push({episodeId:row.episodeId,clipId:row.clipId,message:"Actual Picture identity, order or role cannot be preserved by this folder mapping"});continue;}
                    const scene=prospective.episodes[row.episodeId].sceneRecords[row.sceneId];
                    scene.clips.find((c:Row)=>c.id===row.clipId).pictureOrder=order;
                    changedScenes.add("episodes/"+row.episodeId+"/scenes/"+row.sceneId+".json");
                }
                if(changedScenes.size){
                    prospective.project.formatVersion=2;
                    files["project.json"]=json(prospective.project);
                    for(const episodeId of projectEpisodes)for(const sceneId of prospective.episodes[episodeId].scenes){
                        const key="episodes/"+episodeId+"/scenes/"+sceneId+".json";
                        if(changedScenes.has(key))files[key]=json(prospective.episodes[episodeId].sceneRecords[sceneId]);
                    }
                }
                // Re-run the same production resolver with the persisted explicit order.
                if(!issues.length)for(const row of resolveFolderReferences(prospective)){
                    const evidence=originals.get(row.episodeId)!,original=evidence.clips.get(row.clipId);
                    if(!original||!exactReferences(row,original,evidence.subjects,prospective.assets))issues.push({episodeId:row.episodeId,clipId:row.clipId,message:"Actual Picture identity, order or role cannot be preserved by this folder mapping"});
                    folderClipInput(prospective,row.episodeId,row.clipId);
                }
            }catch(error){issues.push({message:"Prospective reference validation failed: "+String(error)});}
            const provenance={dramaId,episodeIds:wanted,episodes:projectEpisodes,files:Object.fromEntries(Object.entries(files).map(([f,v])=>[f,digest(v)])),media:[...media.values()],takes,issues,warnings};
            const planHash=folderExecutionHash(provenance);
            return {planHash,provenance,files,paths,issues,warnings,projectId,dramaId,takes};
        });
    }
    preview(dramaId:string,episodeIds?:string[]){
        const p=this.collect(dramaId,episodeIds);
        return {planHash:p.planHash,dramaId,episodeIds:p.provenance.episodeIds,blocking:p.issues,warnings:p.warnings,
            counts:{episodes:p.provenance.episodes.length,files:Object.keys(p.files).length,archiveMedia:p.provenance.media.length,physicalCopies:p.paths.size,takes:p.takes.length},mediaSubmitted:false,sourceUnchanged:true};
    }
    copy(dramaId:string,episodeIds:string[]|undefined,expectedHash:string,destination:string){
        if(!path.isAbsolute(destination))throw Error("Destination must be absolute");
        const root=path.resolve(destination),parent=path.dirname(root);
        if(fs.realpathSync(parent)!==parent||fs.lstatSync(root,{throwIfNoEntry:false}))throw Error("Migration destination must be a new directory under a real local parent");
        const plan=this.collect(dramaId,episodeIds);
        if(plan.planHash!==expectedHash)throw Error("Migration source changed; preview again");
        if(plan.issues.length)throw Error("Migration blocked: "+plan.issues.map(i=>i.message).join("; "));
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
            for(const row of resolved){
                const legacy=JSON.parse(plan.files[".canvas/migration/"+row.episodeId+"/checkout.json"]);
                const ep=loaded.episodes[row.episodeId],clip=ep.sceneRecords[row.sceneId].clips.find(c=>c.id===row.clipId)!;
                const original=legacy.clips.find((c:Row)=>c.targetId===clip.legacyTargetId);
                const source=JSON.parse(plan.files[".canvas/migration/"+row.episodeId+"/production.json"]).draft.director?.source;
                const subjects=new Map(rows(source?.subject_registry).map(s=>[String(s.id),s]));
                if(!original||!exactReferences(row,original,subjects,loaded.assets))throw Error("Reference identity/order/role mismatch: "+row.episodeId+"/"+row.clipId);
                folderClipInput(loaded,row.episodeId,row.clipId);
            }
            for(const take of plan.takes){
                if(take.legacy?.type==="selected")take.legacy.folderBasis=folderExecutionHash(folderClipInput(loaded,take.episodeId,take.clipId));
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
