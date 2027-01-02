import { FolderClipRefinement } from "./folder-clip-refinement.js";
import { FolderRefinement } from "./folder-refinement.js";
import type { Stores } from "../stores/index.js";
import {resolveDirectingRules} from "@basketikun/canvas-agent/drama/directing-rules";
import {auditFolderRhythm} from "@basketikun/canvas-agent/drama/folder-rhythm-audit";
import fs from "node:fs";
import sharp from "sharp";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { readFolderProject, initFolderProject, resolveFolderPath, hashFolderFile, folderProjectSchema, folderSavedVideoModel, folderIdSchema, folderIdPathRegExp, FolderValidationError, type FolderSourceText } from "@basketikun/canvas-agent/drama/folder-project";
import {folderContinuity} from "@basketikun/canvas-agent/drama/folder-continuity";
import { validateFolderReferences, resolveFolderReferences, previewFolderLook, previewFolderScene } from "@basketikun/canvas-agent/drama/folder-references";
import { buildFolderEditPlan, applyFolderEditPlan, isEditableFolderSource, FolderEditConflict, checkpointFolderEditSnapshot, createFolderEpisode, batchCreateFolderEpisodes, changeFolderEpisodeMembership, setFolderEpisodeArchived, importFolderDirectorPack, previewFolderEpisodeSplit, applyFolderEpisodeSplit, recoverFolderEpisodeSplit } from "@basketikun/canvas-agent/drama/folder-transactions";
import {listFolderEditSnapshots,diffFolderEditSnapshot,previewFolderMissingRestore,applyFolderMissingRestore} from "@basketikun/canvas-agent/drama/folder-edit-history";
import {listFolderQualityReviews,recordFolderQualityReview} from "@basketikun/canvas-agent/drama/folder-quality-review";
import { mergeFolderSource } from "@basketikun/canvas-agent/drama/folder-source-merge";
import { folderSelectionsSchema } from "@basketikun/canvas-agent/drama/folder-project";
import {type FolderProductionOrchestrator} from "./folder-orchestrator.js";
import {folderProductionPlanRequestSchema} from "@basketikun/canvas-agent/drama/folder-production-plan";
import { FolderExecutionService, folderPreviewInput, folderRunInput, folderBatchPreviewInput, folderBatchRunInput, folderTargetInput, folderAttemptInput, folderAdoptInput } from "./folder-execution-service.js";
import { readFolderHistory, preserveFolderSelection, folderClipInput, folderExecutionHash, folderTailBasisMatches } from "@basketikun/canvas-agent/drama/folder-execution";
import { FolderMigrationService, recoverMigratedEpisodeSources } from "../drama/folder-migration.js";
import { startFolderFinalExport,folderFinalStatus,folderFinalDownload } from "../drama/folder-final-export.js";
import type { VideoConcatBackend } from "../engine-contract/video-concat.js";
import { previewFolderDelivery, prepareFolderDelivery } from "../drama/folder-delivery.js";
import { JianyingZipWriter, writeJianyingExport, normalizeDraftRoot } from "../drama/jianying-export.js";
import { importJianyingDraftLocal, JianyingLocalImportError } from "../drama/jianying-local-import.js";
import { isLocalConnection } from "./connection-routes.js";
import { DATA_DIR } from "../config.js";
import { listFolderProjects } from "./folder-catalog.js";

const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const key=z.string().min(1);
const openInput=z.object({directory:key,title:key.optional()}).strict();
const saveInput=z.object({file:key,baseline:z.string(),baselineHash:z.string().regex(/^[a-f0-9]{64}$/),text:z.string(),sourceEpisodeId:folderIdSchema.optional(),unlockPrompt: z.literal(true).optional()}).strict();
const mime:Record<string,string>={".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp",".mp4":"video/mp4",".webm":"video/webm",".wav":"audio/wav",".mp3":"audio/mpeg"};
type Loaded=ReturnType<typeof readFolderProject>;
type Session={root:string;projectId:string;token:string;cachedMedia:Map<string,{stat:string;digest:string}>;cachedSource:Map<string,FolderSourceText&{stat:string}>;cachedClipBasis:Map<string,{basis:string;inputHash?:string}>;viewedMedia:Map<string,string>;lastView?:Loaded};
class FolderSessionExpired extends Error {}

/** Separate local authoring workspace: no SQLite mirror, no pipeline, no
 * arbitrary file read/write endpoint. The explicit local open is the scope;
 * all subsequent paths must be consumed by the validated folder manifest. */
export function registerFolderProjectRoutes(app:Express,config:{token:string;requireNetworkToken?:boolean},execution?:FolderExecutionService,migration?:FolderMigrationService,localProxyProof=process.env.INFINITE_CANVAS_FOLDER_PROXY_PROOF,production?:FolderProductionOrchestrator,stores?:Stores,concat?:VideoConcatBackend) {
    const sessions=new Map<string,Session>();
    const base="/folder-projects";
    const catalogRoot=()=>path.join(DATA_DIR,"folder-projects");
    app.use(base,(req,res,next)=>{
        const token=req.headers.authorization?.replace(/^Bearer\s+/i,"")??req.query.token;
        // The managed desktop proxy preserves the actual loopback peer and
        // original Host, and privately attests requests with no incoming proxy
        // headers. All other forwarded requests remain ineligible, even with a token.
        const forwarded=Object.keys(req.headers).filter(name=>name==="forwarded"||name.startsWith("x-forwarded-")||name==="via");
        const proof=req.headers["x-ic-folder-local-proof"];
        const trustedProxy=!!localProxyProof&&proof===localProxyProof&&forwarded.length===1&&forwarded[0]==="x-forwarded-for"&&
            ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(String(req.headers["x-forwarded-for"]??""));
        const reason=!isLocalConnection(req)?"non_local_source":
            (forwarded.length||proof!==undefined)&&!trustedProxy?"untrusted_proxy":
            config.requireNetworkToken?"deployment_restricted":
            typeof token!=="string"||!config.token||token!==config.token?"authentication_required":null;
        if(reason){
            res.status(403).json({ok:false,code:"FOLDER_LOCAL_ONLY",reason,error:"Folder projects require an authenticated direct local request or the trusted desktop Backend proxy."});return;
        }
        res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");next();
    });
    const handle=(res:Response,error:unknown)=>{
        if(error instanceof FolderSessionExpired)return res.status(404).json({ok:false,code:"FOLDER_SESSION_EXPIRED",error:error.message});
        if(error instanceof FolderEditConflict)return res.status(409).json({ok:false,code:"FOLDER_EDIT_CONFLICT",paths:error.paths,error:error.message});
        if(error instanceof FolderValidationError)return res.status(422).json({ok:false,code:"FOLDER_INVALID",issues:error.issues,error:error.message});
        return res.status(400).json({ok:false,error:error instanceof Error?error.message:String(error)});
    };
    const directory=(value:string,creating=false)=>{
        if(!path.isAbsolute(value)||value.startsWith("\\\\")||value.startsWith("//"))throw Error("Choose an absolute local directory");
        const absolute=path.resolve(value),check=creating?path.dirname(absolute):absolute;
        if(fs.realpathSync(check)!==check)throw Error("Linked or redirected project roots are not supported");
        return absolute;
    };
    const signature=(file:string)=>{
        const st=fs.statSync(file,{bigint:true});
        return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(":");
    };
    const cachedDigest=(session:Session,file:string)=>{
        const absolute=resolveFolderPath(session.root,file),stat=signature(absolute);
        const cached=session.cachedMedia.get(file);
        if(cached?.stat===stat)return cached.digest;
        const digest=hashFolderFile(session.root,file);
        if(stat!==signature(resolveFolderPath(session.root,file)))throw Error("Media changed during read: "+file);
        session.cachedMedia.set(file,{stat,digest});return digest;
    };
    const cachedSourceText=(session:Session,file:string):FolderSourceText=>{
        const absolute=resolveFolderPath(session.root,file),stat=signature(absolute);
        const cached=session.cachedSource.get(file);
        if(cached?.stat===stat)return cached;
        const bytes=fs.readFileSync(absolute);
        if(stat!==signature(resolveFolderPath(session.root,file)))throw Error("Source changed during read: "+file);
        let text:string;
        try{text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);}
        catch{throw new FolderValidationError([{code:"INVALID_UTF8",path:file,message:"Expected UTF-8 text"}]);}
        const result={stat,text,sha256:createHash("sha256").update(bytes).digest("hex")};
        session.cachedSource.set(file,result);return result;
    };
    const load=(session:Session,fresh=false)=>{
        directory(session.root);
        // Only advisory reads use process-local stat caches; every authoritative
        // write, submission, adoption and delivery calls load(session,true).
        const p=readFolderProject(session.root,{includeSourceFiles:true,
            ...(fresh?{}:{mediaHash:(_root,file)=>cachedDigest(session,file),sourceText:(_root,file)=>cachedSourceText(session,file)})});
        if(p.project.id!==session.projectId)throw Error("Project identity changed; reopen explicitly");
        if(!fresh)for(const file of session.cachedSource.keys())if(!Object.hasOwn(p.sourceFiles??{},file)&&file!=="migration.json"&&!file.startsWith(".canvas/migration/"))session.cachedSource.delete(file);
        return p;
    };
    const snapshot=(session:Session,p:Loaded)=>{
        const refs=validateFolderReferences(p);
        const media=new Set<string>();
        for(const row of refs)for(const r of row.references)media.add(r.file);
        for(const asset of Object.values(p.assets))for(const look of Object.values(asset.looks))
            for(const f of [look.portrait,look.fullbody,look.main])if(f)media.add("assets/"+({character:"characters",scene:"scenes",prop:"props"} as const)[asset.kind]+"/"+asset.id+"/"+f);
        for(const ep of Object.values(p.episodes))for(const selection of Object.values(ep.selections))media.add(selection.file);
        const mediaRows=[...media].filter(file=>/^(assets|media)\//.test(file)&&mime[path.extname(file).toLowerCase()]&&Object.hasOwn(p.inputHashes,file)).map(file=>({file,sha256:p.inputHashes[file]}));
        session.viewedMedia=new Map(mediaRows.map(row=>[row.file,row.sha256]));session.lastView=p;
        const recovered=recoverMigratedEpisodeSources(p,file=>cachedSourceText(session,file));
        const episodes=Object.fromEntries(Object.entries(p.episodes).map(([id,ep])=>[id,{...ep,...recovered[id]}]));
        return {sessionId:session.token,directory:session.root,project:p.project,assets:p.assets,episodes,references:refs,
            continuity:Object.fromEntries(p.project.episodes.map(id=>[id,folderContinuity(p,id)])),
            files:Object.entries(p.sourceFiles??{}).filter(([file])=>isEditableFolderSource(file)).map(([file,text])=>({file,text,sha256:p.inputHashes[file]})),
            media:mediaRows,
            revision:hash(JSON.stringify(Object.entries(p.inputHashes).sort(([a],[b])=>a.localeCompare(b)))),mediaSubmitted:false};
    };
    const sessionOf=(req:Request)=>{
        const s=sessions.get(String(req.params.sessionId));
        if(!s)throw new FolderSessionExpired("Folder session expired; reopen the project directory");
        return s;
    };
    const refinement=stores?new FolderRefinement(stores):undefined;
    const clipRefinement=stores?new FolderClipRefinement(stores):undefined;
    if(clipRefinement)for(const action of ["open","candidates","adopt","author-preview","author-apply"] as const){
        app.post(base+"/:sessionId/clip-refinement/"+action,async(req,res)=>{
            try{const s=sessionOf(req),result=await clipRefinement.run(s,action,req.body);res.json({ok:true,...result,...(action==="adopt"||action==="author-apply"?{snapshot:snapshot(s,load(s))}:{})});}
            catch(error){handle(res,error);}
        });
    }
    if(refinement){
        for(const action of ["open","candidates","adopt","restore"] as const){
            app.post(base+"/:sessionId/refinement/"+action,async(req,res)=>{
                try{res.json({ok:true,...await refinement.run(sessionOf(req),action,req.body)});}
                catch(error){handle(res,error);}
            });
        }
    }
    if(migration){
        const migrationSource=z.object({dramaId:key,episodeIds:z.array(key).min(1).optional()}).strict();
        app.post(base+"/migration/preview",(req,res)=>{
            try{const input=migrationSource.parse(req.body);res.json({ok:true,...migration.preview(input.dramaId,input.episodeIds)});}catch(error){handle(res,error);}
        });
        app.post(base+"/migration/copy",(req,res)=>{
            try{const input=migrationSource.extend({directory:key,expectedHash:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body);res.json({ok:true,...migration.copy(input.dramaId,input.episodeIds,input.expectedHash,directory(input.directory,true))});}catch(error){handle(res,error);}
        });
        app.post(base+"/migration/verify",(req,res)=>{
            try{const input=z.object({directory:key}).strict().parse(req.body);res.json({ok:true,...migration.verify(directory(input.directory))});}catch(error){handle(res,error);}
        });
    }
    app.get(base+"/catalog",(_req,res)=>{
        try{
            const root=catalogRoot();
            res.json({ok:true,dataDir:DATA_DIR,root,projects:listFolderProjects(root),mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    // Local recovery remains available when an ordinary complete project open
    // fails. The same authenticated local-only middleware governs these routes.
    const recoveryDirectory=z.object({directory:key}).strict();
    const recoveryScope=recoveryDirectory.extend({snapshotId:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
    const recoveryEpisode=recoveryScope.extend({episodeId:folderIdSchema}).strict();
    app.post(base+"/recovery/history",(req,res)=>{
        try{
            const root=directory(recoveryDirectory.parse(req.body).directory);
            const manifest=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(root,"project.json"),"utf8")));
            const snapshots=listFolderEditSnapshots(root).filter(s=>s.projectId===manifest.id).map(s=>({id:s.id,kind:s.kind,createdAt:s.createdAt,files:Object.keys(s.files).length}));
            res.json({ok:true,projectId:manifest.id,snapshots,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/recovery/diff",(req,res)=>{
        try{const input=recoveryScope.parse(req.body);res.json({ok:true,...diffFolderEditSnapshot(directory(input.directory),input.snapshotId)});}catch(error){handle(res,error);}
    });
    app.post(base+"/recovery/preview",(req,res)=>{
        try{const input=recoveryEpisode.parse(req.body);res.json({ok:true,plan:previewFolderMissingRestore(directory(input.directory),input.snapshotId,input.episodeId)});}catch(error){handle(res,error);}
    });
    app.post(base+"/recovery/apply",(req,res)=>{
        try{
            const input=recoveryEpisode.extend({planId:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body),root=directory(input.directory);
            const plan=previewFolderMissingRestore(root,input.snapshotId,input.episodeId);
            if(plan.id!==input.planId)return res.status(409).json({ok:false,code:"FOLDER_RECOVERY_CHANGED",error:"Recovery preview changed; review the latest files before restoring"});
            res.json({ok:true,...applyFolderMissingRestore(root,plan)});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/open",(req,res)=>{
        try{
            const input=openInput.parse(req.body),root=directory(input.directory,!!input.title);
            if(input.title)initFolderProject(root,{title:input.title});
            recoverFolderEpisodeSplit(root,assertEpisodeIdle);
            refinement?.recover(root);
            clipRefinement?.recover(root);
            const p=readFolderProject(root,{includeSourceFiles:true});
            const checkpoint=checkpointFolderEditSnapshot(root,p);
            const existing=[...sessions.values()].find(s=>s.root===root&&s.projectId===p.project.id);
            // One session per root per Backend process, with source always read on demand.
            const s=existing??{root,projectId:p.project.id,token:randomUUID(),cachedMedia:new Map(),cachedSource:new Map(),cachedClipBasis:new Map(),viewedMedia:new Map()};
            sessions.set(s.token,s);
            res.json({ok:true,...snapshot(s,p),...(checkpoint?{editCheckpointId:checkpoint.id}:{})});
        }catch(error){handle(res,error);}
    });
    app.get(base+"/:sessionId",(req,res)=>{
        try{
            const s=sessionOf(req),p=load(s),revision=hash(JSON.stringify(Object.entries(p.inputHashes).sort(([a],[b])=>a.localeCompare(b))));
            if(req.query.revision===revision)return res.json({ok:true,unchanged:true,revision});
            res.json({ok:true,...snapshot(s,p)});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/episodes/create",(req,res)=>{
        try{
            const s=sessionOf(req),input=z.object({
                episodeId:folderIdSchema,expectedManifestHash:z.string().regex(/^[a-f0-9]{64}$/),
                title:z.string().trim().min(1).max(60),sourceFormat:z.enum(["novel","script","storyboard"]),
                sourceText:z.string(),anchor:z.object({episodeId:folderIdSchema,position:z.enum(["before","after"])}).strict().optional(),
            }).strict().parse(req.body);
            const receipt=createFolderEpisode(s.root,s.projectId,input);
            res.json({ok:true,...snapshot(s,load(s)),receipt});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/episodes/batch-create",(req,res)=>{
        try{
            const s=sessionOf(req),input=z.object({expectedManifestHash:z.string().regex(/^[a-f0-9]{64}$/),
                chapters:z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/)),perEpisode:z.number().int().min(1).max(12)}).strict().parse(req.body);
            const receipt=batchCreateFolderEpisodes(s.root,s.projectId,input);
            res.json({ok:true,...snapshot(s,load(s)),receipt});
        }catch(error){handle(res,error);}
    });
    const assertEpisodeIdle=(p:Loaded,episodeId:string)=>{
        const activeStates=new Set(["pending","waiting-tailframe","submitting","running","capturing","reconciling","registered","queued"]);
        const plans=production?.status(p);
        if(plans&&"runs" in plans&&plans.runs.some(run=>run.rows.some(row=>row.episodeId===episodeId&&activeStates.has(row.state))))throw Error("This episode has unresolved background production; cancel or reconcile it first");
        if(execution?.queue(p).some(row=>row.episodeId===episodeId&&activeStates.has(row.state)))throw Error("This episode has an unresolved original task; finish or reconcile it first");
        const ep=p.episodes[episodeId];
        for(const clipId of Object.keys(ep.prompts)){
            const portable=readFolderHistory(p,episodeId,clipId);
            // Older copied journals do not necessarily have a capture intent.
            if(!execution&&portable.attempts.length)throw Error("Original task status unavailable; retain this episode");
            if(execution){const h=execution.history(p,episodeId,clipId);
                if(h.attempts.some(a=>a.pending||["queued","running","registered","awaiting_confirmation","admitted_missing"].includes(a.status)||a.status==="relocated"&&!h.takes.some(t=>t.attemptId===a.id)||a.status==="succeeded"&&!h.takes.some(t=>t.attemptId===a.id)))throw Error("This episode contains an unresolved portable task receipt");}
        }
    };
    const splitRequest=z.object({episodeId:folderIdSchema,afterTargetIds:z.array(folderIdSchema).min(1),titles:z.array(z.string().trim().min(1)).optional(),expectedTargetOrder:z.array(folderIdSchema).min(2).optional()}).strict();
    app.post(base+"/:sessionId/episodes/split-preview",(req,res)=>{
        try{const s=sessionOf(req),input=splitRequest.parse(req.body);res.json({ok:true,...previewFolderEpisodeSplit(s.root,s.projectId,input,assertEpisodeIdle)});}
        catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/episodes/split-apply",(req,res)=>{
        try{
            const s=sessionOf(req),{expectedPlanHash,...input}=splitRequest.extend({expectedPlanHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);
            const receipt=applyFolderEpisodeSplit(s.root,s.projectId,input,expectedPlanHash,assertEpisodeIdle);
            res.json({ok:true,...snapshot(s,load(s,true)),receipt});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/episodes/archive",(req,res)=>{
        try{
            const s=sessionOf(req),input=z.object({episodeId:folderIdSchema,expectedHash:z.string().regex(/^[a-f0-9]{64}$/),archived:z.boolean()}).strict().parse(req.body);
            const receipt=setFolderEpisodeArchived(s.root,s.projectId,input,assertEpisodeIdle);
            res.json({ok:true,...snapshot(s,load(s)),receipt});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/episodes/membership",(req,res)=>{
        try{
            const s=sessionOf(req),input=z.object({episodeId:folderIdSchema,expectedManifestHash:z.string().regex(/^[a-f0-9]{64}$/),action:z.enum(["retire","restore"]),confirmText:z.string().optional()}).strict().parse(req.body);
            const receipt=changeFolderEpisodeMembership(s.root,s.projectId,input,assertEpisodeIdle);
            res.json({ok:true,...snapshot(s,load(s)),receipt});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/save",(req,res)=>{
        try{
            const s=sessionOf(req),input=saveInput.parse(req.body),p=load(s,true);
            if(!isEditableFolderSource(input.file)||!Object.hasOwn(p.sourceFiles??{},input.file))
                throw Error("File is not an editable source in this project");
            if(input.sourceEpisodeId){
                const ep=p.episodes[input.sourceEpisodeId];
                if(!ep)throw new FolderEditConflict(["project.json"]);
                const sources={...ep,...recoverMigratedEpisodeSources(p,file=>cachedSourceText(s,file))[ep.id]};
                if(!sources.sourceChapterFiles?.some(chapter=>chapter.file===input.file))throw new FolderEditConflict([`episodes/${ep.id}/episode.json`]);
            }
            if(hash(input.baseline)!==input.baselineHash)throw Error("Invalid edit baseline digest");
            const current=p.sourceFiles![input.file];
            const result=mergeFolderSource(input.file,input.baseline,input.text,current);
            if(result.conflicts.length)return res.status(409).json({ok:false,code:"FOLDER_MERGE_CONFLICT",error:"Conflicting source edits",file:input.file,
                baseline:input.baseline,local:input.text,remote:current,remoteHash:p.inputHashes[input.file],conflicts:result.conflicts});
            const merged=result.text!;
            // Never allow an edit to silently turn this open folder into a different project.
            if(input.file==="project.json"){
                const manifest=folderProjectSchema.parse(JSON.parse(merged));
                if(manifest.id!==s.projectId)throw Error("Project identity is immutable in an open session");
                if(manifest.videoModel!==p.project.videoModel&&manifest.videoModel&&execution&&!execution.models().some(m=>m.id===manifest.videoModel))throw Error("请选择已配置的固定视频工作流");
                if(JSON.stringify([...manifest.episodes].sort())!==JSON.stringify([...p.project.episodes].sort())||JSON.stringify(manifest.retiredEpisodes??[])!==JSON.stringify(p.project.retiredEpisodes??[])||JSON.stringify(manifest.episodeMembershipReceipts??{})!==JSON.stringify(p.project.episodeMembershipReceipts??{}))throw Error("Use the explicit episode membership action");
            }
            if(/\/selections\.json$/.test(input.file)){
                const id=input.file.split("/")[1],old=p.episodes[id]?.selections??{},next=folderSelectionsSchema.parse(JSON.parse(merged));
                for(const [clipId,selection] of Object.entries(old)){
                    if(JSON.stringify(selection)!==JSON.stringify(next?.[clipId])){
                        if(next?.[clipId]?.takeId)throw Error("Use the take adoption action to change a historical selection");
                        preserveFolderSelection(p,id,clipId);
                    }
                }
                for(const [clipId,value] of Object.entries(next??{}))if(!Object.hasOwn(old,clipId)&&(value as {takeId?:string})?.takeId)throw Error("Use the take adoption action to select a historical take");
            }
            // Saving direct authoring text does not depend on the selected videos in
            // other Clips. The written file remains CAS protected and the complete
            // prospective project is still validated by the transaction.
            const authoring=folderIdPathRegExp("episodes\\/{id}\\/(prompts\\/{id}\\.md|scenes\\/{id}\\.json)").test(input.file);
            const scope=authoring?{readPaths:[input.file,input.file.split("/").slice(0,2).join("/")+"/episode.json"]}:undefined;
            const changes=[{path:input.file,after:merged}];
            if(input.unlockPrompt){
                const ep=p.episodes[input.file.split("/")[1]],clipId=input.file.split("/").at(-1)?.slice(0,-3);
                if(!ep||!clipId||input.file!==`episodes/${ep.id}/prompts/${clipId}.md`)throw Error("Explicit prompt unlock is only valid for the current Clip prompt");
                const scene=Object.values(ep.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId));
                if(!scene)throw Error("Unknown folder Clip");
                if(scene.clips.find(c=>c.id===clipId)?.inputLocked===true){
                    const clips=scene.clips.map(c=>{if(c.id!==clipId)return c;const next={...c,inputLocked:false};delete next.inputLockedAt;return next;});
                    changes.push({path:`episodes/${ep.id}/scenes/${scene.id}.json`,after:JSON.stringify({...scene,clips},null,2)+"\n"});
                }
            }
            const plan=buildFolderEditPlan(p.inputHashes,changes,scope);
            const receipt=applyFolderEditPlan(s.root,plan);
            const next=load(s);
            res.json({ok:true,...snapshot(s,next),receipt,merged:merged!==input.text});
        }catch(error){handle(res,error);}
    });
    // Reuse the same dependency-bound plans as the offline CLI. Scope is one file;
    // the server rederives the requested plan rather than accepting client-authored content.
    const referenceRequest=z.discriminatedUnion("kind",[
        z.object({kind:z.literal("look"),assetId:key,lookId:key,episodeId:key.optional()}).strict(),
        z.object({kind:z.literal("scene"),episodeId:key,sceneId:key,assetId:key,lookId:key.optional(),targetIds:z.array(key).min(1).optional()}).strict(),
    ]);
    const referencePlan=(p:Loaded,input:z.infer<typeof referenceRequest>)=>input.kind==="look"?previewFolderLook(p,input):previewFolderScene(p,input);
    app.post(base+"/:sessionId/reference-preview",(req,res)=>{
        try{
            const plan=referencePlan(load(sessionOf(req),true),referenceRequest.parse(req.body));
            res.json({ok:true,planId:plan.plan?.id??null,affected:plan.affected.map(a=>({episodeId:a.episodeId,clipId:a.clipId,sceneId:a.sceneId,promptReviewRequired:a.promptReviewRequired,selectedMediaRetained:a.selectedMediaRetained})),blockers:plan.blockers,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/reference-apply",(req,res)=>{
        try{
            const s=sessionOf(req),input=z.object({request:referenceRequest,planId:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);
            const plan=referencePlan(load(s,true),input.request);
            if(!plan.plan||plan.plan.id!==input.planId)throw new FolderEditConflict([plan.sourceFile]);
            const receipt=applyFolderEditPlan(s.root,plan.plan);
            res.json({ok:true,...snapshot(s,load(s)),receipt,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    const deliveryInput=z.object({episodeId:key,draftRoot:z.string().max(4096).optional()}).strict();
    app.post(base+"/:sessionId/delivery-preview",async(req,res)=>{
        try{
            const result=await previewFolderDelivery(load(sessionOf(req),true),deliveryInput.parse(req.body));
            res.json({ok:true,preview:result.preview,unknownInputs:result.unknownInputs,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/delivery-export",async(req,res)=>{
        let writer:JianyingZipWriter|undefined;
        try{
            const plan=await prepareFolderDelivery(load(sessionOf(req),true),deliveryInput.extend({revision:key,allowHistorical:z.boolean()}).parse(req.body));
            res.type("application/zip").setHeader("Content-Disposition",`attachment; filename="jianying-draft.zip"; filename*=UTF-8''${encodeURIComponent(plan.draft.fileName)}`);
            writer=new JianyingZipWriter(chunk=>res.write(chunk));
            res.on("drain",()=>writer?.resume());res.on("close",()=>writer?.terminate());
            await writeJianyingExport(plan.draft,writer,plan.evidence);res.end();
        }catch(error){writer?.terminate();if(res.headersSent)res.destroy();else handle(res,error);}
    });
    // Reuse the measured selected-media preview and the native Jianying
    // importer. Folder routes already enforce authenticated local access.
    app.post(base+"/:sessionId/delivery-import",async(req,res)=>{
        try{
            const input=deliveryInput.extend({draftRoot:z.string().max(4096),revision:z.string().regex(/^[a-f0-9]{64}$/),allowHistorical:z.boolean()}).parse(req.body);
            const draftRoot=normalizeDraftRoot(input.draftRoot);
            if(!path.isAbsolute(draftRoot)||draftRoot.startsWith("\\\\")||draftRoot.startsWith("//"))throw Error("Choose a local absolute Jianying draft directory");
            const session=sessionOf(req),root=directory(draftRoot);
            const relative=path.relative(session.root,root),reverse=path.relative(root,session.root);
            const contained=(value:string)=>!value||(!path.isAbsolute(value)&&value!==".."&&!value.startsWith(".."+path.sep));
            if(contained(relative)||contained(reverse))throw Error("剪映草稿目录须与当前文件工程独立");
            const plan=await prepareFolderDelivery(load(session,true),{...input,draftRoot});
            directory(root); // the destination may have changed during media probing
            const result=importJianyingDraftLocal(plan.draft,{backupRoot:path.join(DATA_DIR,"jianying-import-backups"),deliveryEvidence:plan.evidence});
            res.json({ok:true,result,mediaSubmitted:false});
        }catch(error){
            if(error instanceof JianyingLocalImportError)return void res.status(400).json({ok:false,code:error.code,error:error.message});
            handle(res,error);
        }
    });
    if(stores&&concat){
        const identity=z.object({episodeId:folderIdSchema,revision:z.string().regex(/^[a-f0-9]{64}$/),attemptId:z.string().uuid()}).strict();
        // Status/recovery only needs the project identity, even when a later
        // authoring edit makes the current scene or prompt temporarily invalid.
        const finalOwner=(req:Request)=>{
            const s=sessionOf(req);directory(s.root);
            const project=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(s.root,"project.json"),"utf8")));
            if(project.id!==s.projectId)throw Error("Project identity changed; reopen");
            return {root:s.root,project};
        };
        app.post(base+"/:sessionId/final-export",async(req,res)=>{
            try{res.json(await startFolderFinalExport(load(sessionOf(req),true),identity.extend({allowHistorical:z.boolean()}).parse(req.body),stores,concat));}
            catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/final-export-status",async(req,res)=>{
            try{res.json(await folderFinalStatus(finalOwner(req),identity.parse(req.body),stores));}
            catch(error){handle(res,error);}
        });
        app.get(base+"/:sessionId/final-export-download",(req,res)=>{
            try{
                const file=folderFinalDownload(finalOwner(req),identity.parse({episodeId:req.query.episodeId,revision:req.query.revision,attemptId:req.query.attemptId}));
                res.download(file,"episode.mp4");
            }catch(error){handle(res,error);}
        });
    }
    const qualityDecision=z.object({episodeId:key,clipId:key,basis:z.string().regex(/^[a-f0-9]{64}$/),dimension:z.enum(["visual","audio"]),decision:z.enum(["acceptable","needs_repair","uncertain"]),note:z.string().max(4096),operationId:z.string().uuid()}).strict();
    app.get(base+"/:sessionId/quality-review",(req,res)=>{
        try{const s=sessionOf(req);directory(s.root);const report=listFolderQualityReviews(s.root,key.parse(req.query.episodeId));
            if(report.projectId!==s.projectId)throw Error("Project identity changed; reopen explicitly");res.json({ok:true,...report});}catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/quality-review",(req,res)=>{
        try{const s=sessionOf(req);directory(s.root);const manifest=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(s.root,"project.json"),"utf8")));
            if(manifest.id!==s.projectId)throw Error("Project identity changed; reopen explicitly");res.json({ok:true,...recordFolderQualityReview(s.root,qualityDecision.parse(req.body))});}catch(error){handle(res,error);}
    });
    app.get(base+"/:sessionId/storyboard-audit",(req,res)=>{
        try{const p=load(sessionOf(req)),episodeId=key.parse(req.query.episodeId),episode=p.episodes[episodeId];
            if(!episode)throw Error("Unknown folder episode");
            const effective=resolveDirectingRules(p.project.directingRules,episode.directingRules);
            res.json({ok:true,effective,...auditFolderRhythm(p,episodeId,{settings:effective.settings,targetEpisodeSeconds:effective.rules.episodeSeconds})});
        }catch(error){handle(res,error);}
    });
    // One read for the bottom queue, even while a creative file is invalid.
    if(execution||production)app.get(base+"/:sessionId/queue",(req,res)=>{
        try{
            const s=sessionOf(req),root=directory(s.root),project=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(root,"project.json"),"utf8")));
            if(project.id!==s.projectId)throw Error("Project identity changed; reopen explicitly");
            const identity={root,project};
            const tasks=execution?.queue(identity)??[];
            const result=production?.status(identity);
            res.json({ok:true,tasks,runs:result&&"runs" in result?result.runs:[]});
        }catch(error){handle(res,error);}
    });
    if(production){
        const productionId=z.string().regex(/^[a-f0-9]{64}$/);
        // Status and cancellation must remain usable while an authoring file
        // is broken. Root and manifest identity are still verified.
        const productionIdentity=(root:string,expected?:string)=>{
            root=directory(root);
            const project=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(root,"project.json"),"utf8")));
            if(expected&&project.id!==expected)throw Error("Project identity changed; reopen explicitly");
            return {root,project};
        };
        const controlSchema=z.object({planId:productionId,action:z.enum(["pause","resume","cancel"])}).strict();
        app.post(base+"/production/status",(req,res)=>{
            try{const input=z.object({directory:key,planId:productionId.optional()}).strict().parse(req.body);
                res.json({ok:true,...production.status(productionIdentity(input.directory),input.planId)});}catch(error){handle(res,error);}
        });
        app.post(base+"/production/control",(req,res)=>{
            try{const input=controlSchema.extend({directory:key}).parse(req.body);
                res.json({ok:true,...production.control(productionIdentity(input.directory),input.planId,input.action)});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/production/preview",async(req,res)=>{
            try{res.json({ok:true,plan:await production.preview(load(sessionOf(req),true),folderProductionPlanRequestSchema.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/production/start",async(req,res)=>{
            try{res.status(201).json({ok:true,...await production.start(load(sessionOf(req),true),req.body)});}catch(error){handle(res,error);}
        });
        app.get(base+"/:sessionId/production/status",(req,res)=>{
            try{const s=sessionOf(req),planId=req.query.planId===undefined?undefined:productionId.parse(req.query.planId);
                res.json({ok:true,...production.status(productionIdentity(s.root,s.projectId),planId)});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/production/control",(req,res)=>{
            try{const s=sessionOf(req),input=controlSchema.parse(req.body);res.json({ok:true,...production.control(productionIdentity(s.root,s.projectId),input.planId,input.action)});}catch(error){handle(res,error);}
        });
    }
    // Read the formal authoring inputs once for the existing director-pack
    // writer. No workflow/model request, and no guessed Picture order.
    app.post(base+"/:sessionId/director-pack-preview",(req,res)=>{
        try{
            const input=z.object({episodeIds:z.array(folderIdSchema).min(1),prompts:z.boolean()}).strict().parse(req.body);
            const s=sessionOf(req),p=load(s,true),ids=new Set(input.episodeIds);
            if(ids.size!==input.episodeIds.length||[...ids].some(id=>!Object.hasOwn(p.episodes,id)))throw Error("Unknown or duplicate folder episode");
            const resolved=resolveFolderReferences(p);
            const episodes=p.project.episodes.filter(id=>ids.has(id)).map(episodeId=>{
                const ep=p.episodes[episodeId],clips=ep.scenes.flatMap(sceneId=>ep.sceneRecords[sceneId].clips.map(clip=>{
                    const row=resolved.find(r=>r.episodeId===episodeId&&r.clipId===clip.id);
                    if(!row||row.issues.length)throw Error("Unresolved references: "+episodeId+"/"+clip.id);
                    const compiled=input.prompts?folderClipInput(p,episodeId,clip.id,[row]):undefined;
                    return {clipId:clip.id,sceneId,shots:clip.shotIds.map(id=>ep.sceneRecords[sceneId].shots.find(shot=>shot.id===id)!),
                        prompt:compiled?.compiledPrompt??"",references:compiled?.references??row.references,
                        incomingBoundary:ep.boundaries?.find(edge=>edge.to===clip.id),size:clip.videoSize??ep.defaults?.videoSize??p.project.videoSize};
                }));
                if(!clips.length)throw Error("Episode has no storyboard: "+episodeId);
                return {episodeId,title:ep.title,fpsNum:ep.fps_num??24,fpsDen:ep.fps_den??1,clips};
            });
            // Refresh the media view to authorize exactly those digest-bound
            // picture URLs; no file contents are returned in this JSON.
            const view=snapshot(s,p);
            res.json({ok:true,sessionId:s.token,projectId:p.project.id,revision:view.revision,episodes,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    app.post(base+"/:sessionId/director-pack-import",async(req,res)=>{
        try{
            const s=sessionOf(req),digest=z.string().regex(/^[a-f0-9]{64}$/);
            const picture=z.object({role:z.string(),sha256:digest,extension:z.enum(["png","jpg","webp"]),base64:z.string().min(1)}).strict();
            const shot=z.object({frames:z.number().int().positive(),title:z.string(),visual:z.string(),action:z.string(),camera:z.unknown(),dialogues:z.array(z.object({speaker:z.string(),text:z.string()}).strict()),imagePrompt:z.string(),videoPrompt:z.string()}).strict();
            const input=z.object({episodeId:folderIdSchema,expectedHash:digest,packName:z.string().trim().min(1),prompts:z.boolean(),fps:z.number().int().positive(),size:z.string().regex(/^[1-9]\d*x[1-9]\d*$/),segments:z.array(z.object({
                id:z.string().min(1),prompt:z.string(),frames:z.number().int().nonnegative(),sceneIndex:z.number().int().nonnegative(),sceneName:z.string(),shots:z.array(shot),
                tailFrame:z.boolean(),motionContext:z.boolean(),videoContinuation:z.boolean(),pictures:z.array(picture),
            }).strict()).min(1)}).strict().parse(req.body);
            // Decode and verify all media before any disk publication. Existing
            // Backend JSON body limit also bounds the total encoded request.
            const segments=[];
            for(const segment of input.segments){
                const pictures=[];
                for(const {base64,...pic} of segment.pictures){
                    const bytes=Buffer.from(base64,"base64");
                    if(bytes.toString("base64")!==base64||createHash("sha256").update(bytes).digest("hex")!==pic.sha256)throw Error("Reference image digest mismatch");
                    const image=sharp(bytes,{failOn:"warning"}),meta=await image.metadata();
                    if(meta.format!==(pic.extension==="jpg"?"jpeg":pic.extension))throw Error("Reference image format mismatch");
                    await image.stats();
                    pictures.push({...pic,bytes});
                }
                segments.push({...segment,shots:segment.shots.map(shot=>({...shot,camera:shot.camera})),pictures});
            }
            const receipt=importFolderDirectorPack(s.root,s.projectId,{...input,segments},assertEpisodeIdle);
            res.json({ok:true,...snapshot(s,load(s,true)),receipt});
        }catch(error){handle(res,error);}
    });
    // Both flags are persisted on the same formal Clip; archived Clips are read-only.
    const segmentFlag=(flag:"archived"|"inputLocked",stamp:"archivedAt"|"inputLockedAt")=>(req:Request,res:Response)=>{
        try{
            const basis={episodeId:folderIdSchema,segmentIds:z.array(folderIdSchema).min(1),expected:z.record(folderIdSchema,z.boolean())};
            const input=flag==="archived"?z.object({...basis,archived:z.boolean()}).strict().parse(req.body)
                :z.object({...basis,inputLocked:z.boolean()}).strict().parse(req.body);
            const enabled="archived" in input?input.archived:input.inputLocked;
            const s=sessionOf(req),p=load(s,true),ep=p.episodes[input.episodeId];
            if(!ep)throw Error("Unknown folder episode");
            const ids=new Set(input.segmentIds),changes=[];
            for(const sceneId of ep.scenes){
                const scene=ep.sceneRecords[sceneId];let changed=false;
                const clips=scene.clips.map(c=>{
                    if(!ids.delete(c.id))return c;
                    const current=c[flag]===true;
                    if(!Object.hasOwn(input.expected,c.id))throw Error("Missing segment "+flag+" edit basis: "+c.id);
                    if(current!==input.expected[c.id]&&current!==enabled)throw new FolderEditConflict(["Clip "+flag+": "+c.id]);
                    if(current===enabled)return c;
                    if(flag==="archived"&&enabled){
                        const active=new Set(["pending","waiting-tailframe","submitting","running","capturing","reconciling","registered","queued","awaiting_confirmation"]);
                        const plans=production?.status(p);
                        if(plans&&"runs" in plans&&plans.runs.some(run=>run.rows.some(row=>row.episodeId===ep.id&&row.clipId===c.id&&active.has(row.state)))||execution?.queue(p).some(row=>row.episodeId===ep.id&&row.clipId===c.id&&active.has(row.state)))throw Error("请等待本段任务结束后再归档："+c.id);
                    }
                    if(c.archived===true&&flag==="inputLocked")throw Error("段已归档，请先取消归档："+c.id);
                    changed=true;
                    const next={...c,[flag]:enabled};
                    if(enabled)next[stamp]=new Date().toISOString();else delete next[stamp];
                    return next;
                });
                if(changed)changes.push({path:"episodes/"+ep.id+"/scenes/"+sceneId+".json",after:JSON.stringify({...scene,clips},null,2)+"\n"});
            }
            if(ids.size)throw Error("Unknown folder Clip: "+[...ids].join(", "));
            const receipt=changes.length?applyFolderEditPlan(s.root,buildFolderEditPlan(p.inputHashes,changes,{readPaths:["episodes/"+ep.id+"/episode.json"]})):{writes:0};
            res.json({ok:true,...snapshot(s,load(s)),receipt,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    };
    app.post(base+"/:sessionId/segment-archive",segmentFlag("archived","archivedAt"));
    app.post(base+"/:sessionId/segment-input-lock",segmentFlag("inputLocked","inputLockedAt"));
    // Pixel dimensions are formal file settings, not database Canvas parameters.
    app.post(base+"/:sessionId/segment-video-sizes",(req,res)=>{
        try{
            const size=z.string().regex(/^[1-9]\d*x[1-9]\d*$/).nullable();
            const input=z.object({episodeId:folderIdSchema,values:z.record(folderIdSchema,size),expected:z.record(folderIdSchema,size)}).strict().parse(req.body);
            const s=sessionOf(req),p=load(s,true),ep=p.episodes[input.episodeId];
            if(!ep)throw Error("Unknown folder episode");
            const ids=new Set(Object.keys(input.values)),changes=[];
            if(!ids.size)throw Error("请选择需要设置分辨率的段");
            for(const sceneId of ep.scenes){
                const scene=ep.sceneRecords[sceneId];let changed=false;
                const clips=scene.clips.map(c=>{
                    if(!ids.delete(c.id))return c;
                    const value=input.values[c.id],current=c.videoSize??null;
                    if(!Object.hasOwn(input.expected,c.id))throw Error("Missing Clip size edit basis: "+c.id);
                    if(current!==input.expected[c.id]&&current!==value)throw new FolderEditConflict(["Clip size: "+c.id]);
                    if(current===value)return c;
                    if(c.archived)throw Error("段已归档，只读；请先取消归档："+c.id);
                    const next={...c};changed=true;
                    if(value===null)delete next.videoSize;else next.videoSize=value;
                    return next;
                });
                if(changed)changes.push({path:"episodes/"+ep.id+"/scenes/"+sceneId+".json",after:JSON.stringify({...scene,clips},null,2)+"\n"});
            }
            if(ids.size)throw Error("Unknown folder Clip: "+[...ids].join(", "));
            const receipt=changes.length?applyFolderEditPlan(s.root,buildFolderEditPlan(p.inputHashes,changes,{readPaths:["episodes/"+ep.id+"/episode.json"]})):{writes:0};
            res.json({ok:true,...snapshot(s,load(s)),receipt,mediaSubmitted:false});
        }catch(error){handle(res,error);}
    });
    // Explicit production actions. The editor/poll/save paths never create a task.
    if(execution){
        app.get(base+"/:sessionId/models",(req,res)=>{
            try{sessionOf(req);res.json({ok:true,models:execution.models()});}catch(error){handle(res,error);}
        });
        const episodeModels=(p:Loaded,episodeId:string)=>{
            const ep=p.episodes[episodeId];
            if(!ep)throw Error("Unknown folder episode");
            const clips=ep.scenes.flatMap(id=>ep.sceneRecords[id].clips);
            return {models:Object.fromEntries(clips.map(c=>[c.id,execution.savedModel(p,episodeId,c.id)])),
                explicit:Object.fromEntries(clips.flatMap(c=>c.videoModel?[[c.id,c.videoModel]]:[]))};
        };
        app.get(base+"/:sessionId/segment-video-models",(req,res)=>{
            try{res.json({ok:true,...episodeModels(load(sessionOf(req)),key.parse(req.query.episodeId))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/segment-video-models",(req,res)=>{
            try{
                const input=z.object({episodeId:key,segmentIds:z.array(key).min(1).max(1000),
                    model:z.string().trim().min(1).max(1024).nullable(),expected:z.record(key,z.string().nullable())}).strict().parse(req.body);
                const s=sessionOf(req),p=load(s,true),ep=p.episodes[input.episodeId];
                if(!ep)throw Error("Unknown folder episode");
                if(input.model&&!execution.models().some(m=>m.id===input.model))throw Error("请选择已配置的固定视频工作流");
                const ids=new Set(input.segmentIds),applied:Array<{segmentId:string;binding:"canvas"}>=[],changes=[];
                const failures:Array<{segmentId:string;reason:string}>=[];
                const current=episodeModels(p,input.episodeId).explicit;
                for(const id of ids){
                    if(!Object.hasOwn(input.expected,id))throw Error("Missing model edit basis: "+id);
                    if((current[id]??null)!==input.expected[id]&&(current[id]??null)!==input.model)throw new FolderEditConflict(["Clip model: "+id]);
                }
                for(const sceneId of ep.scenes){
                    const scene=ep.sceneRecords[sceneId];
                    let changed=false;
                    const clips=scene.clips.map(c=>{
                        if(!ids.delete(c.id))return c;
                        applied.push({segmentId:c.id,binding:"canvas"});
                        if((c.videoModel??null)===input.model)return c;
                        changed=true;
                        const next={...c};
                        if(input.model===null)delete next.videoModel;else next.videoModel=input.model;
                        return next;
                    });
                    if(changed)changes.push({path:"episodes/"+input.episodeId+"/scenes/"+sceneId+".json",after:JSON.stringify({...scene,clips},null,2)+"\n"});
                }
                for(const segmentId of ids)failures.push({segmentId,reason:"该段不在当前分集"});
                if(changes.length)applyFolderEditPlan(s.root,buildFolderEditPlan(p.inputHashes,changes,{readPaths:["episodes/"+input.episodeId+"/episode.json"]}));
                const next=load(s);
                res.json({ok:true,...snapshot(s,next),applied,failures,mediaSubmitted:false});
            }catch(error){handle(res,error);}
        });
        app.get(base+"/:sessionId/history",(req,res)=>{
            try{const target=folderTargetInput.parse({episodeId:req.query.episodeId,clipId:req.query.clipId});res.json({ok:true,...execution.history(load(sessionOf(req)),target.episodeId,target.clipId)});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/preview",async(req,res)=>{
            try{res.json({ok:true,...await execution.preview(load(sessionOf(req),true),folderPreviewInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/run",async(req,res)=>{
            try{res.status(201).json({ok:true,...await execution.run(load(sessionOf(req),true),folderRunInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/batch-preview",async(req,res)=>{
            try{res.json({ok:true,...await execution.previewBatch(load(sessionOf(req),true),folderBatchPreviewInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/batch-run",async(req,res)=>{
            try{res.status(201).json({ok:true,...await execution.runBatch(load(sessionOf(req),true),folderBatchRunInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/close-unsubmitted",(req,res)=>{
            try{res.json({ok:true,...execution.closeUnsubmitted(load(sessionOf(req),true),folderAttemptInput.parse(req.body)),mediaSubmitted:false});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/reclaim",async(req,res)=>{
            try{res.json({ok:true,...await execution.reclaim(load(sessionOf(req),true),folderAttemptInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/capture",(req,res)=>{
            try{res.json({ok:true,take:execution.capture(load(sessionOf(req),true),folderAttemptInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/local-take",(req,res)=>{
            try{res.json({ok:true,take:execution.localTake(load(sessionOf(req),true),folderTargetInput.parse(req.body))});}catch(error){handle(res,error);}
        });
        app.post(base+"/:sessionId/adopt",(req,res)=>{
            try{const s=sessionOf(req),receipt=execution.adopt(load(s,true),folderAdoptInput.parse(req.body));res.json({ok:true,...snapshot(s,load(s)),receipt});}catch(error){handle(res,error);}
        });
        // Bulk staleness read for the studio cards: same basis as history(),
        // without hashing every historical video on each media request.
        app.get(base+"/:sessionId/input-outdated",(req,res)=>{
            try{
                const s=sessionOf(req),episodeId=key.parse(req.query.episodeId),p=load(s);
                const ep=p.episodes[episodeId];
                if(!ep)throw Error("Unknown folder episode");
                const outdated:Record<string,true>={},resolved=resolveFolderReferences(p);
                const rows=new Map(resolved.filter(r=>r.episodeId===episodeId).map(r=>[r.clipId,r]));
                const clips=new Map(ep.scenes.flatMap(sceneId=>{
                    const scene=ep.sceneRecords[sceneId],shots=new Map(scene.shots.map(sh=>[sh.id,sh]));
                    return scene.clips.map(clip=>[clip.id,{sceneId,clip,shots:clip.shotIds.map(id=>shots.get(id))}] as const);
                }));
                let compiledClips=0;
                const dialogueRule=resolveDirectingRules(p.project.directingRules,ep.directingRules).dialogue;
                for(const cacheKey of s.cachedClipBasis.keys())if(cacheKey.startsWith(episodeId+"/")&&!Object.hasOwn(ep.prompts,cacheKey.slice(episodeId.length+1)))s.cachedClipBasis.delete(cacheKey);
                for(const [clipId,selection] of Object.entries(ep.selections)){
                    const history=readFolderHistory(p,episodeId,clipId);
                    const take=history.takes.find(t=>t.file===selection.file&&(!selection.sha256||t.sha256===selection.sha256)&&(!selection.takeId||t.id===selection.takeId));
                    if(!take)continue;
                    const attempt=history.attempts.find(a=>a.id===take.attemptId);
                    // Use the exact fields consumed by folderClipInput, including
                    // ordered resolved Picture slots, formal shots, incoming edge,
                    // FPS and authored text. Cache only this advisory result.
                    const scoped=clips.get(clipId),row=rows.get(clipId),cacheKey=episodeId+"/"+clipId;
                    const {archived:_archived,archivedAt:_archivedAt,inputLocked:_inputLocked,inputLockedAt:_inputLockedAt,...clipInputFields}=scoped?.clip??{};
                    const basis=folderExecutionHash([scoped?{...scoped,clip:clipInputFields}:null,ep.prompts[clipId],ep.fps_num,ep.fps_den,ep.boundaries?.filter(b=>b.to===clipId),scoped?.clip.videoSize??ep.defaults?.videoSize??p.project.videoSize,dialogueRule,row]);
                    let compiled=s.cachedClipBasis.get(cacheKey);
                    if(compiled?.basis!==basis){
                        compiledClips++;
                        let inputHash:string|undefined;
                        try{inputHash=folderExecutionHash(folderClipInput(p,episodeId,clipId,row?[row]:[]));}catch{/* invalid current input */}
                        compiled={basis,inputHash};s.cachedClipBasis.set(cacheKey,compiled);
                    }
                    const current=compiled.inputHash;
                    if(!current){outdated[clipId]=true;continue;}
                    const stale=attempt?current!==folderExecutionHash(attempt.input.clip)||(attempt.useSavedModel||folderSavedVideoModel(p,episodeId,clipId)!==undefined)&&execution.savedModel(p,episodeId,clipId)!==attempt.input.model||!folderTailBasisMatches(p,attempt.input,resolved)
                        :take.refinement?folderExecutionHash([current,execution.savedModel(p,episodeId,clipId)])!==take.refinement.seedHash
                        :take.legacy?.inputOutdated===true?true
                        :take.legacy?.folderBasis?current!==take.legacy.folderBasis
                        :take.legacy?.inputOutdated??false;
                    if(stale)outdated[clipId]=true;
                }
                res.json({ok:true,episodeId,outdated,diagnostics:{compiledClips}});
            }catch(error){handle(res,error);}
        });
    }
    app.get(base+"/:sessionId/media",(req,res)=>{
        try{
            const s=sessionOf(req),file=key.parse(req.query.file),expected=key.parse(req.query.sha256);
            directory(s.root);
            const manifest=folderProjectSchema.parse(JSON.parse(fs.readFileSync(resolveFolderPath(s.root,"project.json"),"utf8")));
            if(manifest.id!==s.projectId)throw Error("Project identity changed; reopen explicitly");
            if(!/^(assets|media)\//.test(file)||!mime[path.extname(file).toLowerCase()]||!s.lastView)
                return res.status(404).json({ok:false,error:"Media unavailable or changed"});
            // Media authorization comes from the last validated workspace view,
            // or an exact take receipt for a Clip in that view. Range requests
            // verify only the target path and digest, not unrelated sources.
            const visible=s.viewedMedia.get(file)===expected;
            const h=folderTargetInput.safeParse({episodeId:req.query.episodeId,clipId:req.query.clipId});
            const historical=!visible&&h.success&&manifest.episodes.includes(h.data.episodeId)&&readFolderHistory(s.lastView,h.data.episodeId,h.data.clipId).takes.some(t=>t.file===file&&t.sha256===expected);
            if((!visible&&!historical)||cachedDigest(s,file)!==expected)return res.status(404).json({ok:false,error:"Media unavailable or changed"});
            // Serve from the verified descriptor, never reopen the pathname after
            // validation. A replacement/redirect between hash and open is rejected.
            const absolute=resolveFolderPath(s.root,file),fd=fs.openSync(absolute,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
            let transferred=false;
            try{
                const st=fs.fstatSync(fd),exact=fs.fstatSync(fd,{bigint:true});
                const fdSignature=[exact.dev,exact.ino,exact.size,exact.mtimeNs,exact.ctimeNs].join(":");
                if(!st.isFile()||fdSignature!==signature(resolveFolderPath(s.root,file))||fdSignature!==s.cachedMedia.get(file)?.stat)throw Error("Media changed before stream");
                res.type(mime[path.extname(file).toLowerCase()]).setHeader("Content-Security-Policy","default-src 'none'; sandbox");
                // The URL is bound to this verified SHA. Let the browser cache
                // range responses for this immutable media version; the folder
                // API's default no-store policy is for mutable project JSON.
                const etag=`"${expected}"`;
                res.setHeader("Cache-Control","private, max-age=86400, immutable");
                res.setHeader("ETag",etag);
                res.setHeader("Accept-Ranges","bytes");
                const bytes=st.size,requestedRange=req.headers.range;
                if(!requestedRange&&String(req.headers["if-none-match"]??"").split(",").some(tag=>tag.trim()==="*"||tag.trim()===etag||tag.trim()===`W/${etag}`)){
                    res.status(304).end();return;
                }
                // An If-Range validator for a different version means send the
                // full current representation, as required by HTTP range semantics.
                const range=requestedRange&&(!req.headers["if-range"]||req.headers["if-range"]===etag)?requestedRange:undefined;
                let start=0,end=bytes-1;
                if(range){
                    const m=/^bytes=(\d*)-(\d*)$/.exec(range.trim());
                    if(m&& (m[1]||m[2])){start=m[1]?Number(m[1]):Math.max(0,bytes-Number(m[2]));end=m[1]&&m[2]?Math.min(Number(m[2]),bytes-1):bytes-1;}
                    if(!m||!(m[1]||m[2])||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=bytes||end<start){res.setHeader("Content-Range",`bytes */${bytes}`);res.status(416).end();return;}
                    res.status(206).setHeader("Content-Range",`bytes ${start}-${end}/${bytes}`);
                }
                res.setHeader("Content-Length",String(Math.max(0,end-start+1)));
                if(req.method==="HEAD"||bytes===0){res.end();return;}
                const stream=fs.createReadStream(absolute,{fd,start,end,autoClose:true});transferred=true;
                res.on("close",()=>stream.destroy());stream.on("error",error=>res.destroy(error));stream.pipe(res);
            }finally{if(!transferred)fs.closeSync(fd);}
        }catch(error){handle(res,error);}
    });
}
