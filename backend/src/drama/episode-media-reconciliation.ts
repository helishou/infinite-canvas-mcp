import { statSync } from "node:fs";
import { canonicalProduction, productionNumbering } from "@basketikun/canvas-agent/drama/production-contract";
import { episodeFinalInputSummary } from "@basketikun/canvas-agent/drama/clip-freshness";
import { isH3ProductionNodeForOwner, segmentExecutionIndex } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import { selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { storedJsonText } from "../json-storage.js";
import type { BackendDatabase, GenerationLog } from "../db.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import { createStores } from "../stores/index.js";
import { archiveClipShots, archivedClipShotsAreComplete, type ArchivedClipShots } from "./history-clip-inputs.js";
import type { EpisodeProductionService } from "./production.js";
import { selectedClipProvenance, type ClipProvenance } from "./selected-clip-provenance.js";

type Row = Record<string, any>;
const obj = (v:unknown):Row => v && typeof v==="object" && !Array.isArray(v) ? v as Row : {};
const rows = (v:unknown):Row[] => Array.isArray(v) ? v.map(obj) : [];
const str = (v:unknown) => typeof v==="string" && v ? v : undefined;
const validSha = (v:unknown):v is string => typeof v==="string" && /^[a-f0-9]{64}$/i.test(v);
const address = (nodeId:unknown,segmentId:unknown) => JSON.stringify([nodeId,segmentId]);
const proven = (p:ClipProvenance|undefined) => !!p && ["local_verified","inherited_verified","adopted_verified"].includes(p.state);

type Archive = {state:"verified"|"unverified"|"missing"|"invalid";sha256?:string;durationMs?:number;reason?:string};
type CurrentState = "reusable"|"outdated"|"needs_review"|"missing_selection"|"unknown";
type HistoricalState = "current_selection"|"historical"|"retired"|"unknown";
type HistoryEntry = {
    source:"generation_log"|"projection"|"take"|"release"|"legacy_release"|"final_manifest"|"release_manifest";
    receiptId:string; storageKey:string;targetId?:string;nodeId?:string;segmentId?:string;
    generationLogId?:string;takeVersion?:number;takeSha256?:string;version?:number;archive:Archive;
    association:"producer"|"recorded_target"|"unknown";state:HistoricalState;reason?:string;
    reviewCandidate?:{targetId:string;evidence:"same_frozen_shots";inputComparison:"not_proven"};
};

function archiveInspector(db:BackendDatabase) {
    const cache=new Map<string,Archive>();
    return (storageKey:string,claim?:unknown):Archive => {
        let archive=cache.get(storageKey);
        if (!archive) {
            const media=db.getMediaFile(storageKey);
            try {
                const stat=media && statSync(media.filePath,{throwIfNoEntry:false});
                if (!media || !stat) archive={state:"missing",reason:"archive_not_found"};
                else if (!stat.isFile() || !stat.size || stat.size!==media.bytes || !media.mimeType.startsWith("video/"))
                    archive={state:"invalid",reason:"invalid_video_archive"};
                else {
                    const digest=selectedVideoArchiveDigest(media);
                    archive=digest ? {state:validSha(media.sha256)?"verified":"unverified",sha256:digest,
                        ...(typeof media.durationMs==="number"?{durationMs:media.durationMs}:{}),
                        ...(!validSha(media.sha256)?{reason:"historical_digest_missing"}:{})}
                        :{state:"invalid",reason:"archive_digest_mismatch_or_unreadable"};
                }
            } catch { archive={state:"invalid",reason:"archive_unreadable"}; }
            cache.set(storageKey,archive);
        }
        if (claim && archive.sha256) {
            if (!validSha(claim) || claim!==archive.sha256) return {...archive,state:"invalid",reason:"receipt_digest_mismatch"};
            return {...archive,state:"verified",reason:undefined};
        }
        return archive;
    };
}

/** Historical receipts can identify a target even after the old node is retired.
 * Compare whole frozen formal shot content and utterances, not names/numbers/length
 * or the mutable ID of a canvas row. A match is only a review candidate, never an
 * adoption, output reuse, or assertion that prompt/references/settings matched. */
function completeSnapshot(log:GenerationLog):ArchivedClipShots|undefined {
    const submission=obj(log.params.submission);
    return archivedClipShotsAreComplete(submission.shotSnapshot) && validSha(submission.shotSnapshotSourceHash)
        && (obj(submission.numbering).segmentId==null || obj(submission.numbering).segmentId===submission.shotSnapshot.targetId)
        ? submission.shotSnapshot : undefined;
}
function shotContent(snapshot:ArchivedClipShots) {
    return canonicalProduction({fpsNum:snapshot.fpsNum,fpsDen:snapshot.fpsDen,shots:snapshot.shots,utterances:snapshot.utterances});
}

/** Exact producer evidence: use the original task and actual common archive,
 * never infer a historical target from its present physical address. */
function verifiedLog(db:BackendDatabase,log:GenerationLog,storageKey:string,archive:Archive) {
    if (archive.state!=="verified" || log.status!=="success" || !log.nodeId || !log.segmentId || !log.runtimeTaskId) return false;
    const task=db.getTask(log.runtimeTaskId);
    if (!task || task.kind!=="canvas-video" || task.status!=="succeeded" || task.projectId!==log.projectId
        || task.nodeId!==log.nodeId || task.segmentId!==log.segmentId) return false;
    const binding=obj(task.params?.canvasBinding);
    if (Object.entries({projectId:log.projectId,nodeId:log.nodeId,segmentId:log.segmentId,generationLogId:log.id}).some(([k,v])=>binding[k]!=null && binding[k]!==v)) return false;
    const outputs=[...rows(task.outputs),...rows(task.result?.videos),...rows(task.result?.media)].filter(o=>o.storageKey===storageKey);
    const logged=log.outputs.filter(o=>o.storageKey===storageKey);
    // A mutable catalog hash doesn't, by itself, attest to the original
    // generation. Older output receipts often omit their SHA; keep their
    // history and byte availability but don't grant identical-input reuse.
    const claims=[...logged,...outputs];
    return logged.length===1 && outputs.length>0 && claims.some(o=>o.sha256===archive.sha256)
        && claims.every(o=>!o.sha256 || o.sha256===archive.sha256);
}

/**
 * One read-only diagnosis. Formal source owns current membership; history
 * retains all independent generation receipts, release selections, takes and
 * archived projections. Missing live selections are not evidence of lost files.
 */
export function readEpisodeMediaReconciliation(service:EpisodeProductionService,id:string,detail=false) {
    const db=service.storageDatabase();
    return withProjectRead(db.db,()=>{
        const current=service.getForRead(id),owner=service.ownerIdentity(id);
        if (owner.kind!=="episode") throw new Error("媒体对账需要稳定分集 ID");
        const episode=db.getDramaEpisode(owner.id),info=service.episodeInfo(id);
        const project=info.canvasId?db.getCanvasProject(info.canvasId):null;
        const source=current.draft.director?.source;
        const numbering=productionNumbering(source||{});
        const targets=new Set(numbering.clips.map(c=>c.segmentId));
        const formalKnown=!!source && Array.isArray(source.segments) && rows(source.segments).every(s=>!!str(s.id))
            && targets.size===numbering.clips.length;
        const index=segmentExecutionIndex(project?.nodes,owner,{targetIds:targets});
        const inspect=archiveInspector(db);
        const snapshotByTarget=new Map<string,ArchivedClipShots>();
        const shotTargets=new Map<string,string[]>();
        if (formalKnown && source) for(const row of numbering.clips) {
            const snapshot=archiveClipShots(source,{id:row.segmentId,shotIds:row.shots.map(s=>s.shotId)});
            if (!snapshot || !archivedClipShotsAreComplete(snapshot)
                || snapshot.shots.some(shot=>rows(source.shots).filter(s=>s.id===shot.id).length!==1
                    || numbering.clips.filter(c=>c.shots.some(s=>s.shotId===shot.id)).length!==1)) continue;
            snapshotByTarget.set(row.segmentId,snapshot);
            const content=shotContent(snapshot);
            shotTargets.set(content,[...(shotTargets.get(content)||[]),row.segmentId]);
        }
        type PlannerRow=ReturnType<H3RunPlanner["selectedOutputStates"]>[number];
        const states=new Map<string,PlannerRow>();
        let plannerAvailable=!!project;
        // H3's normal cache uses catalog hashes for fast scheduling. A forensic
        // read must also verify the current reference bytes before relying on it.
        // The adapter only changes reads in this report, never the canonical stores.
        const stores=createStores(db), originalMeta=stores.media.meta;
        const verifiedReferenceBytes=new Map<string,boolean>();
        stores.media={...stores.media,meta:key=>{
            const media=originalMeta(key);
            if (!media) return null;
            if (!verifiedReferenceBytes.has(key)) {
                let valid=false;
                try {
                    const stat=statSync(media.filePath,{throwIfNoEntry:false});
                    valid=!!stat?.isFile() && stat.size===media.bytes && !!selectedVideoArchiveDigest(media);
                } catch { /* missing or unreadable */ }
                verifiedReferenceBytes.set(key,valid);
            }
            return verifiedReferenceBytes.get(key)?media:null;
        }};
        if (project) try {
            for (const state of new H3RunPlanner(stores).selectedOutputStates(project))
                states.set(address(state.nodeId,state.segmentId),state);
        } catch { plannerAvailable=false;states.clear(); }
        const clips=numbering.clips.map(row=>{
            const targetId=row.segmentId, live=index.byTarget.get(targetId);
            const base={targetId,clipNumber:row.clipNumber,duration:row.duration};
            if (!formalKnown || !live || !project)
                return {...base,nodeId:null,segmentId:null,state:"unknown" as CurrentState,
                    reason:!formalKnown?"formal_source_ambiguous":index.ambiguous.has(targetId)?"ambiguous_projection":"missing_projection"};
            const {nodeId,segmentId,clip}=live;
            const meta=obj(live.node.metadata);
            const baseBound={...base,nodeId,segmentId};
            const storageKey=str(clip.resultStorageKey);
            if (!storageKey) return {...baseBound,state:"missing_selection" as CurrentState,reason:"no_current_selection"};
            const take=selectedH3Take(clip),takeProof=takeSelectionEvidence(take);
            const generationLogId=str(take?.generationLogId)||str(clip.generationLogId);
            const provenance=selectedClipProvenance(db,{episodeId:owner.id,projectId:project.id,targetId,nodeId,segmentId,clip});
            const archive=inspect(storageKey,takeProof.takeSha256||provenance.inherited?.sha256);
            const freshness=states.get(address(nodeId,segmentId));
            const log=generationLogId && db.getGenerationLog(generationLogId);
            const historical=log && completeSnapshot(log), formal=snapshotByTarget.get(targetId);
            const submission=obj(log && log.params.submission);
            const formalTargetClaims=[obj(submission.shotSnapshot).targetId,obj(submission.numbering).segmentId].filter(v=>v!=null);
            const explicitOwner=meta.productionOwnerKind===owner.kind && meta.productionOwnerId===owner.id;
            const producerVerified=proven(provenance) && (provenance.state!=="local_verified"
                || !!log && verifiedLog(db,log,storageKey,archive));
            let uncertainReference=true;
            try { uncertainReference=compileReferenceSubmission(project,clip).references.some(ref=>
                !ref.storageKey || !stores.media.meta(ref.storageKey)); } catch { /* malformed references remain unverified */ }
            // The same physical execution address can be repurposed. Do not pass a
            // conflicting frozen target/shot receipt on the authority of that address.
            const targetConflict=formalTargetClaims.some(claim=>claim!==(provenance.inherited?.sourceTargetId||targetId));
            const selectedReceiptVerified=producerVerified && archive.state==="verified" && explicitOwner && !targetConflict;
            const contentChanged=historical && formal && shotContent(historical)!==shotContent(formal);
            let state:CurrentState,reason:string;
            if (archive.state==="missing" || archive.state==="invalid") {state="needs_review";reason=archive.reason||"archive_invalid";}
            else if (!selectedReceiptVerified) {
                state="needs_review";reason=targetConflict?"historical_target_conflict":!explicitOwner?"formal_owner_unverified":
                    provenance.reason||archive.reason||"producer_unverified";
            } else if (clip.inputOutdated===true || freshness?.state==="outdated" || contentChanged) {
                state="outdated";reason=contentChanged?"frozen_shots_changed":"current_inputs_changed";
            } else if (freshness?.state==="current" && historical && formal && !uncertainReference) {state="reusable";reason="verified_selected_archive_and_current_inputs";}
            else if (freshness?.state==="current") {state="needs_review";reason=uncertainReference?"reference_archive_unverified":"frozen_formal_shots_missing";}
            else {state="needs_review";reason=freshness?.reviewReason||freshness?.state||(plannerAvailable?"input_comparison_unavailable":"input_planner_unavailable");}
            return {...baseBound,state,reason,storageKey,generationLogId,...takeProof,archive,provenance,selectedReceiptVerified,freshness:freshness?.state??null,
                inputOutdated:clip.inputOutdated===true||freshness?.state==="outdated"||!!contentChanged,
                actualDuration:typeof archive.durationMs==="number"?archive.durationMs/1000:undefined};
        });
        type CurrentClip=typeof clips[number];
        const clipByTarget=new Map<string,CurrentClip>(formalKnown?clips.map(c=>[c.targetId,c]):[]);
        const history:HistoryEntry[]=[];
        const classification=(entry:Omit<HistoryEntry,"state">):HistoricalState=>{
            if (!entry.targetId || !formalKnown || entry.association==="unknown") return "unknown";
            const live=clipByTarget.get(entry.targetId);
            if (!live) return "retired";
            // A matching file/key or target ID alone cannot establish the selected take.
            const sameReceipt=entry.generationLogId && "generationLogId" in live && live.generationLogId===entry.generationLogId
                    && live.segmentId===entry.segmentId && (!entry.nodeId || live.nodeId===entry.nodeId)
                || entry.takeVersion && !entry.generationLogId && "takeVersion" in live && live.takeVersion===entry.takeVersion
                    && !!entry.takeSha256 && live.takeSha256===entry.takeSha256 && live.takeSha256===entry.archive.sha256;
            return sameReceipt && "storageKey" in live && live.storageKey===entry.storageKey && entry.archive.state==="verified"
                && live.archive?.sha256===entry.archive.sha256 && live.selectedReceiptVerified ? "current_selection":"historical";
        };
        const add=(entry:Omit<HistoryEntry,"state">)=>history.push({...entry,state:classification(entry)});
        // Release rows/takes have their own formal target receipts even if canvas
        // rows disappeared; legacy releases and independently adopted takes differ.
        type VersionRow={version:number;clip_id:string;segment_id:string;storage_key:string;source:string|null;generation_log_id?:string;sha256?:string;take_version?:number;take_sha256?:string};
        const selections=db.db.prepare("SELECT version,clip_id,segment_id,storage_key,source,generation_log_id,sha256 FROM clip_video_versions WHERE episode_id=? AND kind='video' ORDER BY version,clip_id").all(owner.id) as VersionRow[];
        const releases=db.db.prepare("SELECT version,clip_id,segment_id,storage_key,source,generation_log_id,take_version,take_sha256 FROM clip_release_selections WHERE episode_id=? ORDER BY version,clip_id").all(owner.id) as VersionRow[];
        const associatedLogs=new Map<string,Set<string>>();
        for (const [row,sourceKind] of [...selections.map(r=>[r,r.source==="take"?"take":"legacy_release"] as const),...releases.map(r=>[r,"release"] as const)]) {
            const logId=str(row.generation_log_id),targetId=str(row.clip_id);
            const archive=inspect(row.storage_key,row.take_sha256||row.sha256);
            add({source:sourceKind,receiptId:JSON.stringify([row.version,row.clip_id]),storageKey:row.storage_key,targetId,segmentId:str(row.segment_id),
                generationLogId:logId,takeVersion:sourceKind==="take"?row.version:row.take_version,takeSha256:row.take_sha256 || (sourceKind==="take"?row.sha256:undefined),version:row.version,archive,
                association:targetId?"recorded_target":"unknown"});
            if (logId && targetId && archive.state==="verified") {
                const key=JSON.stringify([logId,row.storage_key,row.segment_id]);
                const ids=associatedLogs.get(key)||new Set<string>();ids.add(targetId);associatedLogs.set(key,ids);
            }
        }
        const finalValue=current.draft.director?.workflow.finalResource??(episode?.finalResource?{storageKey:episode.finalResource}:null);
        const appendManifest=(value:unknown,sourceKind:"final_manifest"|"release_manifest",version?:number)=>{
            const manifest=obj(obj(value).clipManifest);
            if (manifest.version!==1) return;
            const entries=rows(manifest.clips);
            for (const row of entries) {
                const storageKey=str(row.storageKey),targetId=str(row.targetId),nodeId=str(row.nodeId),segmentId=str(row.segmentId);
                if (!storageKey) continue;
                const unique=!!targetId && !!nodeId && !!segmentId && entries.filter(r=>r.targetId===targetId).length===1;
                add({source:sourceKind,receiptId:JSON.stringify([version??null,obj(value).storageKey,targetId,nodeId,segmentId]),storageKey,targetId,
                    nodeId,segmentId,generationLogId:str(row.generationLogId),takeVersion:typeof row.takeVersion==="number"?row.takeVersion:undefined,
                    takeSha256:str(row.takeSha256),version,archive:inspect(storageKey,row.takeSha256||obj(row.inherited).sha256),
                    association:unique?"recorded_target":"unknown",...(!unique?{reason:"manifest_clip_identity_ambiguous"}:{})});
            }
        };
        appendManifest(finalValue,"final_manifest");
        const historicalVersions=db.db.prepare("SELECT version,snapshot_json FROM episode_production_versions WHERE episode_id=? ORDER BY version").all(owner.id) as {version:number;snapshot_json:unknown}[];
        for (const version of historicalVersions) {
            try {
                const stored=JSON.parse(storedJsonText(version.snapshot_json));
                appendManifest(obj(obj(obj(stored).director).workflow).finalResource,"release_manifest",version.version);
            } catch { /* malformed legacy history never produces inferred rows */ }
        }
        const nodeById=new Map(rows(project?.nodes).map(n=>[n.id,n]));
        for (const node of rows(project?.nodes)) {
            if (!isH3ProductionNodeForOwner(node,owner)) continue;
            const meta=obj(node.metadata),explicit=meta.productionOwnerKind===owner.kind && meta.productionOwnerId===owner.id;
            for (const clip of rows(meta.segments)) {
                const projection=str(obj(clip.productionClipProjection).targetId);
                const targetId=explicit?projection:undefined,segmentId=str(clip.id),nodeId=str(node.id);
                const take=selectedH3Take(clip);
                const selected=str(clip.resultStorageKey);
                let items=rows(clip.results);
                if (selected && take && takeSelectionEvidence(take).takeVersion) {
                    items=items.filter(o=>o.storageKey!==selected || !!o.generationLogId);
                    items.push({...take,storageKey:selected});
                } else if (selected && !items.some(o=>o.storageKey===selected && o.generationLogId===(take?.generationLogId||clip.generationLogId)))
                    items.push({...take,storageKey:selected,generationLogId:take?.generationLogId||clip.generationLogId});
                const seen=new Set<string>();
                for (const result of items) {
                    const storageKey=str(result.storageKey);
                    if (!storageKey || storageKey!==selected && !storageKey.startsWith("video:") && !db.getMediaFile(storageKey)?.mimeType.startsWith("video/")) continue;
                    const generationLogId=str(result.generationLogId);
                    const takeProof=takeSelectionEvidence(result);
                    const key=JSON.stringify([storageKey,generationLogId,takeProof.takeVersion]);
                    if (seen.has(key)) continue;
                    seen.add(key);
                    add({source:"projection",receiptId:JSON.stringify([nodeId,segmentId,key]),storageKey,targetId,nodeId,segmentId,
                        generationLogId,...takeProof,archive:inspect(storageKey,takeProof.takeSha256||result.sha256),
                        association:targetId?"recorded_target":"unknown",...(!targetId?{reason:"projection_formal_owner_or_target_unverified"}:{})});
                }
            }
        }
        if (project) for(let offset=0;;offset+=500) {
            const logs=db.listGenerationLogs({projectId:project.id,status:"success",limit:500,offset});
            for(const log of logs) {
                const node=nodeById.get(log.nodeId);
                if(node && !isH3ProductionNodeForOwner(node,owner)) continue;
                for(const output of log.outputs) {
                    const storageKey=str(output.storageKey);
                    if(!storageKey || !storageKey.startsWith("video:") && !String(output.mimeType||"").startsWith("video/") && !db.getMediaFile(storageKey)?.mimeType.startsWith("video/"))continue;
                    const archive=inspect(storageKey,output.sha256);
                    const producer=verifiedLog(db,log,storageKey,archive);
                    const snapshot=completeSnapshot(log);
                    const registered=associatedLogs.get(JSON.stringify([log.id,storageKey,log.segmentId]));
                    const claims=new Set(registered||[]);
                    const submission=obj(log.params.submission);
                    const frozenTargets=[obj(submission.shotSnapshot).targetId,obj(submission.numbering).segmentId].filter((v):v is string=>!!str(v));
                    for (const claim of frozenTargets) claims.add(claim);
                    // A current local producer selected by exact receipt is evidence
                    // for its current formal target; no guessing for unselected logs.
                    const liveMatches=clips.filter(c=>"storageKey" in c && c.storageKey===storageKey && c.generationLogId===log.id
                        && c.nodeId===log.nodeId && c.segmentId===log.segmentId && c.provenance?.state==="local_verified");
                    if (claims.size && liveMatches.length===1) claims.add(liveMatches[0].targetId);
                    const targetId=claims.size===1?[...claims][0]:undefined;
                    const candidates=producer && snapshot && targetId && targetId===snapshot.targetId ? shotTargets.get(shotContent(snapshot))||[]:[];
                    const candidate=candidates.length===1 && candidates[0]!==targetId?candidates[0]:undefined;
                    add({source:"generation_log",receiptId:log.id,storageKey,targetId,nodeId:log.nodeId,segmentId:log.segmentId,
                        generationLogId:log.id,archive,association:targetId?(producer?"producer":"recorded_target"):"unknown",
                        ...(!targetId?{reason:claims.size>1?"conflicting_formal_targets":"no_formal_target_receipt"}:!producer?{reason:"producer_unverified"}:{}),
                        ...(candidate?{reviewCandidate:{targetId:candidate,evidence:"same_frozen_shots",inputComparison:"not_proven"}}:{})});
                }
            }
            if(logs.length<500)break;
        }

        const finalKey=str(obj(finalValue).storageKey);
        const finalArchive=finalKey?inspect(finalKey,obj(obj(finalValue).technicalVerification).sha256):null;
        const manifest=episodeFinalInputSummary(finalValue,clips);
        const selectedReceiptsVerified=clips.length>0 && clips.every(c=>"selectedReceiptVerified" in c && c.selectedReceiptVerified);
        const finalReceiptDigest=obj(obj(finalValue).technicalVerification).sha256;
        const finalReceiptVerified=validSha(finalReceiptDigest) && finalReceiptDigest===finalArchive?.sha256;
        const count=<T extends {state:string}>(items:readonly T[],state:string)=>items.filter(item=>item.state===state).length;
        const summary={formalClips:clips.length,reusableClips:count(clips,"reusable"),outdatedClips:count(clips,"outdated"),
            reviewClips:count(clips,"needs_review"),missingSelections:count(clips,"missing_selection"),unknownClips:count(clips,"unknown"),
            historicalRecords:history.length,distinctHistoricalArchives:new Set(history.map(h=>h.storageKey)).size,
            historicalRecordsByState:{currentSelection:count(history,"current_selection"),historical:count(history,"historical"),
                retired:count(history,"retired"),unknown:count(history,"unknown")},
            historicalRecordsByArchiveState:{verified:history.filter(h=>h.archive.state==="verified").length,unverified:history.filter(h=>h.archive.state==="unverified").length,
                missing:history.filter(h=>h.archive.state==="missing").length,invalid:history.filter(h=>h.archive.state==="invalid").length},
            candidateRecords:history.filter(h=>h.reviewCandidate).length};
        const candidates=history.flatMap(h=>h.reviewCandidate?[{...h.reviewCandidate,oldTargetId:h.targetId,storageKey:h.storageKey,generationLogId:h.generationLogId}]:[]);
        return {owner,episodeId:owner.id,revision:current.revision,canvasId:project?.id??null,canvasRevision:project?.revision??null,
            formalSourceKnown:formalKnown,summary,clips,final:{storageKey:finalKey??null,archive:finalArchive,manifestComparison:manifest.assembly,
                selectedReceiptsVerified,finalReceiptVerified,verified:manifest.assembly==="selection_matched" && finalArchive?.state==="verified" && finalReceiptVerified && selectedReceiptsVerified,
                // Input freshness is independent from whether the final file used the currently selected cuts.
                currentInputsProven:summary.reusableClips===clips.length && clips.length>0},
            candidates,...(detail?{history}:{}),mediaSubmitted:false as const};
    });
}
