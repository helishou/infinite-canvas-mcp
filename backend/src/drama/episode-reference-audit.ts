import { productionNumbering, resolveSubjectPictureBindingIds } from "@basketikun/canvas-agent/drama/production-contract";
import { compileReferenceSubmission, noDialogue, sameFormalPictureBindingId } from "@basketikun/canvas-agent/reference-contract";
import { isH3ProductionNodeForOwner } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import { applySegmentReferenceOverrides } from "./clip-inputs.js";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { segmentExecutionIndex } from "./segment-execution.js";
import { entityStorageMap, imageStorageKey } from "./reference-storage.js";
import { resolveExactSharedIdentity, isSharedKind } from "./shared-identity.js";
import { diagnoseSharedAssetMetadata } from "./shared-asset-metadata.js";
import { characterPortraitAuthority } from "./character-portrait-authority.js";
import { selectedClipProvenance } from "./selected-clip-provenance.js";
import type { EpisodeProductionService } from "./production.js";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(v=>v && typeof v==="object" && !Array.isArray(v)) : [];
const str=(value:unknown)=>typeof value==="string"?value:"";
const assetId=(r:Row)=>str(r.id||r.asset_id);
const purpose=(r:Row)=>JSON.stringify([...new Set(Array.isArray(r.picturePurpose)?r.picturePurpose.map(String):[])].sort());
const sceneRef=(r:Row)=>r.role==="scene" && (r.usage||"reference")==="reference";
const charRef=(r:Row)=>["character_identity","character_turnaround"].includes(r.role);
const semantic=(r:Row)=>[r.role,r.usage||"reference",r.mediaType||"image",purpose(r)].join("|");
const sameSlot=(a:Row,b:Row)=>Boolean(
    a.subjectId && a.pictureBindingId
        ? a.subjectId===b.subjectId && sameFormalPictureBindingId(a.pictureBindingId,b.pictureBindingId) && semantic(a)===semantic(b)
        : !b.subjectId && !b.pictureBindingId && a.assetId && a.assetId===b.assetId && semantic(a)===semantic(b)
);
type Area="scope"|"scene"|"character"|"other"|"archive"|"prompt"|"selected"|"shared";
type Issue={clipId:string;code:string;message:string;severity:"error"|"warning";area:Area;shotId?:string;assetId?:string;bindingId?:string};
const areaOf=(r:Row):Area=>sceneRef(r)?"scene":charRef(r)?"character":"other";

/** Formal reference audit: the same stable execution index as episode checkout,
 * the authored shot-derived bindings and the actual submission compiler.
 * This reads exactly one transactional production/project snapshot. No write,
 * layout creation, model, task, or automatic media adoption is performed. */
export function readEpisodeReferenceAudit(service:EpisodeProductionService,id:string,targets:string[]=[],detail=false) {
    const db=service.storageDatabase();
    return withProjectRead(db.db,()=>{
        const current=service.getForRead(id),owner=service.ownerIdentity(id),info=service.episodeInfo(id);
        const director=current.draft.director,source=director?.source as Row|undefined;
        const project=info.canvasId?db.getCanvasProject(info.canvasId):null;
        const numbering=productionNumbering(source||{});
        const wanted=new Set(targets.length?targets.map(target=>target.replace(/^segment:/,"")):numbering.clips.map(c=>c.segmentId));
        if([...wanted].some(target=>!numbering.clips.some(c=>c.segmentId===target))) throw Object.assign(new Error("找不到本集对应的正式剧情段"),{code:"CLIP_TARGET_UNKNOWN"});
        const scope=numbering.clips.filter(c=>wanted.has(c.segmentId));
        const allTargets=new Set(numbering.clips.map(c=>c.segmentId));
        const nodes=rows(project?.nodes),index=segmentExecutionIndex(nodes,owner,{targetIds:wanted});
        // Archived nodes and retired formal targets can still contain valuable
        // media; do not treat them as active or as duplicates of live targets.
        const historical=nodes.filter(n=>isH3ProductionNodeForOwner(n,owner)).flatMap(n=>rows(n.metadata?.segments)
            .filter(c=>n.metadata?.productionArchiveLabel || (str(c.productionClipProjection?.targetId) && !allTargets.has(str(c.productionClipProjection?.targetId))))
            .map(c=>({nodeId:n.id,segmentId:c.id,targetId:c.productionClipProjection?.targetId||null,selectedStorageKey:c.resultStorageKey||null})));
        const untracked=nodes.filter(n=>isH3ProductionNodeForOwner(n,owner)&&!n.metadata?.productionArchiveLabel)
            .flatMap(n=>rows(n.metadata?.segments).filter(c=>!str(c.productionClipProjection?.targetId)).map(c=>({nodeId:n.id,segmentId:c.id})));
        const summary={formalClips:scope.length,formalShots:targets.length?new Set(scope.flatMap(c=>c.shots.map(s=>s.shotId))).size:numbering.shots.length,
            resolvedClips:0,historicalClips:historical.length,untrackedCanvasClips:untracked.length,sceneConsistentClips:0,characterConsistentClips:0,
            propConsistentClips:0,archivedReferenceClips:0,promptConsistentClips:0,selectedClips:0,outdatedSelectedClips:0,
            unverifiedSelectedClips:0,rejectedSelectedClips:0,issueCount:0,errorCount:0,warningCount:0};
        const issues:Issue[]=[],details:Row[]=[],sharedAssetDiagnostics:Row[]=[];
        const reportedShared=new Set<string>();
        const result=()=>({ok:issues.every(i=>i.severity!=="error"),clips:summary.resolvedClips,summary:{...summary,issueCount:issues.length,errorCount:issues.filter(i=>i.severity==="error").length,warningCount:issues.filter(i=>i.severity==="warning").length},
            owner,episodeId:current.episodeId,revision:current.revision,canvasId:info.canvasId||null,canvasRevision:project?Number(project.revision):null,
            issues, sharedAssetDiagnostics:sharedAssetDiagnostics.filter(row=>!targets.length||reportedShared.has(row.assetId)),
            ...(detail?{details,historical,untracked}:{}),mediaSubmitted:false as const});
        if(!director||!source||!project) {
            issues.push({clipId:"",area:"scope",severity:"error",code:"NO_PRODUCTION_OR_CANVAS",message:"缺少正式制作稿或画布"});
            return {...result(),code:"NO_PRODUCTION_OR_CANVAS"};
        }
        if(!targets.length)for(const shot of numbering.shots)if(shot.memberships.length!==1)
            issues.push({clipId:"",area:"scope",severity:"error",code:"FORMAL_SHOT_MEMBERSHIP_INVALID",shotId:shot.shotId,message:"正式镜头必须属于唯一剧情段"});
        const shots=rows(source.shots),shotById=new Map(shots.map(s=>[str(s.id),s])),plans=rows(source.asset_plan),
            subjectById=new Map(rows(source.subject_registry).map(s=>[str(s.id),s]));
        const storage=entityStorageMap(nodes,source);
        const pictureBindingsByAsset=new Map<string,Row[]>();
        for(const subject of subjectById.values())for(const binding of rows(subject.pictureBindings)){
            const aid=str(binding.assetId);
            if(aid){const list=pictureBindingsByAsset.get(aid)||[];list.push(binding);pictureBindingsByAsset.set(aid,list);}
        }
        const sharedProjects=new Map<string,ReturnType<typeof db.getCanvasProject>>();
        const sharedProof=new Map<string,ReturnType<typeof resolveExactSharedIdentity>>();
        const planIssues=new Map<string,Omit<Issue,"clipId"|"area">[]>();
        const archive=new Map<string,{sha256:string|null;mimeType:string|null}>();
        const evidence=(r:Row)=>{
            const key=str(r.storageKey);
            if(!key)return {sha256:null,mimeType:null};
            if(!archive.has(key)) {
                const m=db.getMediaFile(key);
                archive.set(key,{sha256:selectedVideoArchiveDigest(m),mimeType:m?.mimeType||null});
            }
            return archive.get(key)!;
        };
        // Use canonical shared addresses from the same read-only proof as the
        // editor; a stale draft cache or coincidentally equal media is not proof.
        for(const plan of plans.filter(p=>p.sharedSource)) {
            const ref=plan.sharedSource,aid=assetId(plan),kind=str(plan.kind||plan.asset_kind);
            if(!isSharedKind(kind))continue;
            const key=JSON.stringify([kind,ref]);
            if(!sharedProof.has(key))sharedProof.set(key,resolveExactSharedIdentity(db,{consumerOwner:owner,kind,dramaId:ref.dramaId,assetId:ref.assetId,sourceProjectId:ref.sourceProjectId,sourceNodeId:ref.sourceNodeId}));
            const proof=sharedProof.get(key)!;
            const pending:Omit<Issue,"clipId"|"area">[]=[];
            if(proof.status!=="resolved") {
                storage.set(aid,"");
                pending.push({severity:"error",code:proof.code,assetId:aid,message:"共享来源未经过唯一身份核验"});
                sharedAssetDiagnostics.push({assetId:aid,kind,identity:{status:proof.status,code:proof.code,requested:ref},archive:{comparison:"identity_unverified"}});
            } else {
                const address=proof.canonical;
                if(!sharedProjects.has(address.sourceProjectId))sharedProjects.set(address.sourceProjectId,db.getCanvasProject(address.sourceProjectId));
                const matches=rows(sharedProjects.get(address.sourceProjectId)?.nodes).filter(n=>n.id===address.sourceNodeId&&n.type===kind);
                const node=matches.length===1?matches[0]:undefined;
                const identity={status:"resolved",requested:ref,canonical:address,matchedBy:proof.matchedBy,identityRevision:proof.identityRevision,sourceRevision:proof.sourceRevision};
                const key=node?imageStorageKey(node.metadata||{},kind):"";
                storage.set(aid,key);
                if(!node){
                    pending.push({severity:"error",code:"SHARED_NODE_MISSING",assetId:aid,message:"正式共享节点不存在或归属不唯一"});
                    sharedAssetDiagnostics.push({assetId:aid,kind,identity,archive:{comparison:"source_missing"}});
                } else {
                    // Exact registered source is a prerequisite to comparing
                    // bytes. An equal digest cannot establish identity.
                    const canonical=evidence({storageKey:key}), cachedBinding=director.assets[aid];
                    const cachedKey=str(cachedBinding?.storageKey),cached=evidence({storageKey:cachedKey});
                    const canonicalVerified=Boolean(canonical.sha256&&canonical.mimeType?.startsWith("image/"));
                    const cacheVerified=Boolean(cached.sha256&&cached.mimeType?.startsWith("image/")&&(!cachedBinding?.sha256||cachedBinding.sha256===cached.sha256));
                    // A pinned picture/other purpose is not a stale primary
                    // cover. Only compare a directly keyed, unpinned cache to
                    // the current shared cover. Actual slots are audited below.
                    const bindings=pictureBindingsByAsset.get(aid)||[];
                    const selectionSpecific=bindings.some(b=>b.selection?.mode==="selected_result")||bindings.length>1;
                    const comparison=!key?"source_empty":!canonicalVerified?"source_unverified":
                        selectionSpecific?"selection_specific":!cachedKey?"projection_missing":!cacheVerified?"projection_unverified":
                        canonical.sha256===cached.sha256?(key===cachedKey?"same_archive":"same_bytes"):"different_bytes";
                    const protectedPortrait=kind==="character"&&characterPortraitAuthority(db,node,address).portraits.length>0;
                    const metadata=diagnoseSharedAssetMetadata(plan,node,plan.sharedMetadataSnapshot,protectedPortrait);
                    const fields=metadata.differences.map(({field,disposition,...values})=>({field,disposition,...(detail?values:{})}));
                    sharedAssetDiagnostics.push({assetId:aid,kind,identity,archive:{comparison,canonical:{storageKey:key||null,sha256:canonical.sha256,verified:canonicalVerified},
                        projection:{nodeId:cachedBinding?.nodeId||null,storageKey:cachedKey||null,sha256:cached.sha256,claimedSha256:cachedBinding?.sha256||null,verified:cacheVerified}},metadata:{fields,requiresReview:metadata.requiresReview}});
                    if(metadata.requiresReview)pending.push({severity:"warning",code:"SHARED_METADATA_DRIFT",assetId:aid,message:"共享名称/说明/提示词存在差异："+fields.filter(f=>!["formatting_only","display_projection_only","protected"].includes(f.disposition)).map(f=>f.field+"="+f.disposition).join("；")});
                    // These describe a redundant cache, not the actual ordered
                    // reference slots; leave the latter's validation unchanged.
                    if(comparison==="different_bytes")pending.push({severity:"warning",code:"SHARED_PROJECTION_MEDIA_DRIFT",assetId:aid,message:"分集缓存图与已核验的共享源图字节不同；引用仍以正式选择为准"});
                    else if(comparison==="projection_unverified")pending.push({severity:"warning",code:"SHARED_PROJECTION_MEDIA_UNVERIFIED",assetId:aid,message:"分集缓存媒体摘要无法核验"});
                }
            }
            planIssues.set(aid,pending);
        }
        // Resolve asset IDs or explicitly registered scene entity IDs. Never
        // identify a shot's environment by a narrative occurrence ID, name,
        // arbitrary suffix or by equal archive bytes.
        const scenePlans=plans.filter(p=>(p.kind||p.asset_kind)==="scene");
        const scenePlanIds=(key:string)=>[...new Set(scenePlans.filter(p=>assetId(p)===key || str(p.entity_id||p.entityId)===key).map(assetId))];
        for(const formal of scope) {
            const clipId=formal.segmentId,local:Issue[]=[];
            const add=(area:Area,code:string,message:string,extra:Partial<Issue>={})=>local.push({clipId,area,code,message,severity:"error",...extra});
            const live=index.byTarget.get(clipId);
            for(const member of formal.shots)if(!shotById.has(member.shotId))add("scope","FORMAL_SHOT_MISSING","剧情段引用不存在的正式镜头",{shotId:member.shotId});
            const derived=deriveSegmentReferenceBindings(source,director,clipId,formal.shots.map(s=>s.shotId),shots,storage,true);
            const expected=rows(applySegmentReferenceOverrides({referenceBindings:derived.bindings.map(b=>({...b}))},source.segments,clipId).referenceBindings).filter(r=>r.enabled!==false);
            const sceneDetails:Row[]=[];
            for(const {shotId} of formal.shots) {
                const shot=shotById.get(shotId);if(!shot)continue;
                for(const usage of rows(shot.subject_usages)) {
                    const subject=subjectById.get(str(usage.subjectId));
                    if(!subject){add("scope","FORMAL_SUBJECT_MISSING","镜头主体未登记",{shotId});continue;}
                    const kind=subject.kind;
                    if(usage.presentation==="offscreen_voice" || (usage.presentation!=="visible"&&kind!=="scene"))continue;
                    if(!rows(subject.pictureBindings).length && shot.referenceAuthority!=="explicit" && usage.pictureBindingMode!=="explicit")continue;
                    const resolved=resolveSubjectPictureBindingIds(subject,usage);
                    for(const message of resolved.issues)add(kind==="scene"?"scene":kind==="character"?"character":"other","FORMAL_PICTURE_SELECTION_INVALID",message,{shotId});
                }
                const chosen=str(director.shotInputs?.[shotId]?.sceneAssetId);
                const ordinalSet=new Set(derived.referencesByShot[shotId]||[]);
                const formalScenes=derived.legend.filter(ref=>ref.kind==="scene" && ordinalSet.has(ref.ordinal));
                const ids=[...new Set(formalScenes.map(r=>r.assetId))];
                const candidates=chosen?scenePlanIds(chosen):[];
                // Explicit formal subject usages own their picture selection.
                // A different explicit scene input cannot be masked by that
                // projection (nor by a coincidentally correct current picture).
                if(chosen && candidates.length!==1) add("scene","SHOT_SCENE_INPUT_UNRESOLVED","镜头 sceneAssetId 不指向唯一登记场景",{shotId,assetId:chosen});
                else if(chosen && ids.length && !ids.includes(candidates[0]))
                    add("scene","SHOT_SCENE_INPUT_MISMATCH","镜头 sceneAssetId 与正式环境 Subject/Picture 所属资产不一致",{shotId,assetId:chosen});
                const occurrence=str(shot.source_scene_id);
                if(occurrence && rows(source.script_scenes).length && !rows(source.script_scenes).some(s=>s.id===occurrence))
                    add("scope","SCRIPT_OCCURRENCE_MISSING","镜头 source_scene_id 未对应正式叙事场次",{shotId,severity:"warning"});
                if(detail)sceneDetails.push({shotId,sceneId:shot.scene_id||null,sourceSceneId:occurrence||null,sceneAssetId:chosen||null,formalSceneAssets:ids});
            }
            for(const warning of derived.warnings) {
                if(warning.includes("已跳过场景参考"))add("scene","SCENE_SELECTION_UNRESOLVED",warning);
                else if(warning.includes("已回退到默认场景图"))add("scene","SCENE_SELECTION_FALLBACK",warning,{severity:"warning"});
                else if(!local.some(i=>i.code==="FORMAL_PICTURE_SELECTION_INVALID"&&warning===`镜头 ${i.shotId}: ${i.message}`))
                    add("other","FORMAL_REFERENCE_DIAGNOSTIC",warning,{severity:"warning"});
            }
            for(const r of expected) {
                const pending=planIssues.get(str(r.assetId))||[];
                if(planIssues.has(str(r.assetId))) {
                    const fresh=!reportedShared.has(str(r.assetId));reportedShared.add(str(r.assetId));
                    local.push(...pending.filter(p=>fresh||p.severity==="error").map(p=>({...p,clipId,area:areaOf(r)})));
                }
                if(!r.storageKey)add(areaOf(r),"EMPTY_MEDIA","正式参考缺少已登记媒体",{assetId:r.assetId,bindingId:r.id});
            }
            if(!live) {
                add("scope",index.ambiguous.has(clipId)?"AMBIGUOUS_CLIP_BINDING":"CLIP_NOT_ON_CANVAS","正式剧情段没有唯一有效画布 Clip");
                issues.push(...local);if(detail)details.push({clipId,clipNumber:formal.clipNumber,bindingStatus:index.ambiguous.has(clipId)?"ambiguous":"missing",shots:sceneDetails});
                continue;
            }
            summary.resolvedClips++;
            // Same compiler used by reference submission, with the original
            // prompt (checkout deliberately leaves that out of its reference basis).
            const compiled=compileReferenceSubmission(project,live.clip);
            const actual=compiled.references,used=new Set<number>();
            for(const expectedRef of expected) {
                const area=areaOf(expectedRef);
                const matches=actual.map((ref,i)=>({ref,i})).filter(({ref,i})=>!used.has(i)&&sameSlot(expectedRef,ref));
                // Legal character-group looks must belong to this exact formal
                // subject, and be independently validated by the shared compiler.
                // No "same bytes" or guessed equivalent asset name fallback.
                let match=matches.length===1?matches[0]:undefined;
                let explicitGroup=false;
                if(!match && !matches.length && area==="character" && expectedRef.subjectId && !expectedRef.resultSelectionPolicy) {
                    const group=actual.map((ref,i)=>({ref,i})).filter(({ref,i})=>!used.has(i)&&ref.groupId&&ref.subjectId===expectedRef.subjectId
                        && !ref.pictureBindingId && !!expectedRef.sourceNodeId && ref.sourceNodeId===expectedRef.sourceNodeId
                        && ref.role===expectedRef.role && ref.usage===expectedRef.usage && ref.mediaType===expectedRef.mediaType);
                    if(group.length===1&&!compiled.issues.some(issue=>issue.severity==="error"&&issue.groupId===group[0].ref.groupId)){
                        match=group[0];explicitGroup=true;
                    }
                }
                if(!match){add(area,matches.length>1?"DUPLICATE_BINDING":"MISSING_BINDING","未找到唯一匹配正式身份和用途的实际参考",{assetId:expectedRef.assetId,bindingId:expectedRef.id});continue;}
                used.add(match.i);
                const claimed=plans.find(p=>assetId(p)===match.ref.assetId);
                if(!explicitGroup&&claimed&&expectedRef.assetId!==match.ref.assetId)
                    add(area,"FORMAL_ASSET_ID_MISMATCH","实际参考的登记资产与正式 Picture 选择不同",{assetId:match.ref.assetId,bindingId:match.ref.id});
                if(!explicitGroup && expectedRef.storageKey && match.ref.storageKey!==expectedRef.storageKey) {
                    const a=evidence(expectedRef),b=evidence(match.ref);
                    if(a.sha256&&a.sha256===b.sha256) add(area,"REFERENCE_STORAGE_ALIAS","已核验同一正式身份的归档字节一致，媒体键不同",{severity:"warning",assetId:expectedRef.assetId,bindingId:match.ref.id});
                    else add(area,"STALE_MEDIA","实际参考图与正式选择不同",{assetId:expectedRef.assetId,bindingId:match.ref.id});
                }
            }
            for(const [i,r] of actual.entries()) {
                if(r.subjectId&&r.pictureBindingId&&!rows(subjectById.get(r.subjectId)?.pictureBindings).some(b=>sameFormalPictureBindingId(b.id,r.pictureBindingId)))
                    add(areaOf(r),"PICTURE_IDENTITY_MISMATCH","参考图绑定不属于所声明的正式 Subject",{assetId:r.assetId,bindingId:r.id});
                if(!used.has(i)) {
                    const formalOrdinary=(r.role==="scene"||charRef(r)||r.role==="prop") && r.usage==="reference" && r.subjectId && r.pictureBindingId;
                    add(areaOf(r),formalOrdinary?"UNEXPECTED_FORMAL_PICTURE":"UNKNOWN_ASSET",
                        formalOrdinary?"实际引用声明正式身份，但该槽位不属于本段有效正式集合":"实际参考不在本段应有的正式参考集合中（可能是手动、历史或附加参考）",
                        {severity:formalOrdinary?"error":"warning",assetId:r.assetId,bindingId:r.id});
                }
                const m=evidence(r);
                if(!m.sha256||!m.mimeType?.startsWith(r.mediaType+"/"))add("archive","REFERENCE_ARCHIVE_UNVERIFIED","实际参考媒体不存在、字节摘要不匹配或类型不符",{assetId:r.assetId,bindingId:r.id});
            }
            for(const r of expected)if(r.storageKey&&!evidence(r).sha256)add("archive","FORMAL_ARCHIVE_UNVERIFIED","正式参考媒体无法核验",{assetId:r.assetId,bindingId:r.id});
            const logical=new Set<string>();
            for(const r of actual) {
                const key=r.subjectId&&r.pictureBindingId?JSON.stringify([r.subjectId,r.pictureBindingId,semantic(r)])
                    :JSON.stringify([r.subjectId||"",r.groupId||"",r.outfitId||"",r.assetId,semantic(r)]);
                if(logical.has(key))add(areaOf(r),"DUPLICATE_ACTUAL_SLOT","实际引用含相同逻辑槽位的多份绑定",{bindingId:r.id});
                logical.add(key);
            }
            for(const issue of compiled.issues) {
                if(issue.code==="catalog_asset_missing")continue; // archived/manual reference need not be registered twice
                const area=issue.code.startsWith("character_group")?"character":
                    /prompt|picture|reference_identity|subject_token|outfit/.test(issue.code)?"prompt":"other";
                add(area,issue.code,issue.message,{severity:issue.severity,...(issue.bindingId?{bindingId:issue.bindingId}:{})});
            }
            if(!str(live.clip.prompt).trim())add("prompt","PROMPT_EMPTY","片段缺少正文");
            // A literal marker inside dialogue is not a media reference.
            const outside=noDialogue(compiled.compiledPrompt);
            if(actual.some(r=>r.mediaType==="image"&&r.usage==="reference")&&!/<\s*(?:Picture|Subject)\s*\d+\s*>/i.test(outside))
                add("prompt","PROMPT_MISSING_PICTURE","片段有图片参考，但正文未声明 Picture/Subject 关系",{severity:"warning"});
            let selected:Row|null=null;
            if(live.clip.resultStorageKey) {
                summary.selectedClips++;
                if(live.clip.inputOutdated===true)summary.outdatedSelectedClips++;
                const proof=owner.kind==="episode"?selectedClipProvenance(db,{episodeId:owner.id,projectId:project.id,targetId:clipId,nodeId:live.nodeId,segmentId:live.segmentId,clip:live.clip}):null;
                if(proof?.state==="rejected")summary.rejectedSelectedClips++;
                else if(!proof||!["local_verified","inherited_verified","adopted_verified"].includes(proof.state))summary.unverifiedSelectedClips++;
                selected={storageKey:live.clip.resultStorageKey,inputOutdated:live.clip.inputOutdated===true,provenance:proof};
                if(!proof?.eligible)add("selected","SELECTED_PROVENANCE_UNVERIFIED","当前选片的来源尚不可确认",{severity:"warning"});
            }
            if(!local.some(i=>i.area==="scene"&&i.severity==="error"))summary.sceneConsistentClips++;
            if(!local.some(i=>i.area==="character"&&i.severity==="error"))summary.characterConsistentClips++;
            if(!local.some(i=>i.area==="other"&&i.severity==="error"))summary.propConsistentClips++;
            if(!local.some(i=>i.area==="archive"&&i.severity==="error")&&!local.some(i=>["EMPTY_MEDIA","MISSING_BINDING","reference_media_missing","source_result_unavailable"].includes(i.code)))summary.archivedReferenceClips++;
            if(!local.some(i=>i.area==="prompt"))summary.promptConsistentClips++;
            if(detail)details.push({clipId,clipNumber:formal.clipNumber,nodeId:live.nodeId,segmentId:live.segmentId,bindingStatus:"resolved",shots:sceneDetails,
                expectedReferences:expected.map(r=>({assetId:r.assetId,subjectId:r.subjectId,pictureBindingId:r.pictureBindingId,picturePurpose:r.picturePurpose,role:r.role,storageKey:r.storageKey,...evidence(r)})),
                actualReferences:actual.map(r=>({id:r.id,ordinal:r.ordinal,mediaType:r.mediaType,assetId:r.assetId,subjectId:r.subjectId,pictureBindingId:r.pictureBindingId,picturePurpose:r.picturePurpose,role:r.role,storageKey:r.storageKey,...evidence(r)})),selected});
            issues.push(...local);
        }
        // Preserve previous audit visibility for unused shared assets when
        // auditing the whole episode, without including unrelated scope.
        if(!targets.length)for(const [id,pending] of planIssues)if(!reportedShared.has(id))issues.push(...pending.map(p=>({...p,clipId:"",area:"shared" as const})));
        return result();
    });
}
