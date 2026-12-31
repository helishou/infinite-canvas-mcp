import {createHash} from "node:crypto";
import {canonicalProduction} from "./production-contract.js";
import {productionOwnerPath} from "./production-owner.js";
import type {referenceCitationReviewEvidence} from "../canvas/reference-prompt-edit.js";

type Api={post(path:string,body:unknown):Promise<unknown>};
type CitationEvidence=ReturnType<typeof referenceCitationReviewEvidence>;
type Archive={storageKey:string;sha256:string|null;mimeType:string|null;verified:boolean};
type ContextRow={targetId:string;status:"unchanged"|"repairable"|"author_review"|"blocked";clipNumber:number;reason?:string;
    authorBasis?:string;citationEvidence?:CitationEvidence;archives?:Archive[];prompt?:string;[key:string]:unknown};
type Snapshot={ok:true;episodeId:string;canvasId:string;revision:number;canvasRevision:number;rows:ContextRow[];mediaSubmitted:false;mediaAuthorized:false;[key:string]:unknown};
const identity=(value:unknown):value is string=>typeof value==="string"&&!!value.trim();
const hash=(value:unknown)=>createHash("sha256").update(canonicalProduction(value)).digest("hex");
const sha=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
function base(episodeId:string){
    if(!identity(episodeId))throw Error("Specify an exact episode identity");
    return productionOwnerPath({kind:"episode",id:episodeId})+"/reference-repair";
}

/** Group only by recorded old identity and current reference identity. Physical
 * slots and logical ordinals differ across Clips; matching a name, equal bytes
 * or an ordinal alone cannot merge two semantic judgments. Unknown identities
 * remain isolated for the author, not collapsed into a guessed scenario. */
function groupReviewRows(rows:ContextRow[]){
    const groups=new Map<string,{groupId:string;reason:string;transition:unknown;targets:Map<string,{targetId:string;clipNumber:number;tokens:Set<string>}>}>();
    const add=(row:ContextRow,transition:unknown,reason:string,token:string)=>{
        const groupId=hash(transition);
        let group=groups.get(groupId);
        if(!group){group={groupId,reason,transition,targets:new Map()};groups.set(groupId,group);}
        let target=group.targets.get(row.targetId);
        if(!target){target={targetId:row.targetId,clipNumber:row.clipNumber,tokens:new Set()};group.targets.set(row.targetId,target);}
        if(token)target.tokens.add(token);
    };
    for(const row of rows.filter(row=>row.status==="author_review")){
        const evidence=row.citationEvidence;
        if(!evidence?.citations.length){add(row,{targetId:row.targetId,unresolved:true,reason:row.reason??"citation evidence unavailable"},row.reason??"citation evidence unavailable","");continue;}
        for(const {token,original,current,reason} of evidence.citations){
            const refs=current?evidence.references.filter(ref=>current.referenceIds.includes(ref.id)):[];
            const currentIdentity=refs.map(({assetId,subjectId,pictureBindingId,picturePurpose,role,usage,mediaType,sourceNodeId,groupId,outfitId,storageKey})=>
                ({assetId,subjectId:subjectId??null,pictureBindingId:pictureBindingId??null,picturePurpose:[...(picturePurpose??[])].sort(),role,usage,mediaType,sourceNodeId:sourceNodeId??null,groupId:groupId??null,outfitId:outfitId??null,storageKey}));
            currentIdentity.sort((a,b)=>canonicalProduction(a).localeCompare(canonicalProduction(b)));
            const oldIdentity=original&&original.slotKind!=="unknown"?{slotKind:original.slotKind,
                subjectId:original.subjectId,pictureBindingId:original.pictureBindingId,assetId:original.assetId,sourceNodeId:original.sourceNodeId,
                role:original.role,usage:original.usage,groupOutfit:original.groupOutfit??null,picturePurpose:[...original.picturePurpose].sort(),archiveEvidence:original.archiveEvidence,archiveKeys:[...original.archiveKeys].sort(),
                // On a non-formal legacy use, the saved physical binding may be the only identity proof.
                ...(original.slotKind==="media"&&!original.pictureBindingId&&!original.groupOutfit?{slotId:original.id}:{})}:null;
            // Never merge different unknown/ambiguous subjects or a current slot
            // whose occurrence is not backed by a resolvable formal reference.
            const verifiedArchives=new Set((row.archives??[]).filter(archive=>archive.verified&&sha(archive.sha256)).map(archive=>archive.storageKey));
            const canGroup=Boolean(oldIdentity&&original&&original.archiveEvidence==="recorded"&&original.archiveKeys.length&&
                original.archiveKeys.every(key=>verifiedArchives.has(key))&&refs.length&&refs.every(ref=>ref.storageKey&&verifiedArchives.has(ref.storageKey))&&
                (original.slotKind==="subject"&&original.subjectId||original.slotKind==="media"&&(original.pictureBindingId||original.groupOutfit))&&
                (current?.subjectId||currentIdentity.some(ref=>ref.subjectId||ref.pictureBindingId||ref.assetId)));
            const transition={old:oldIdentity,current:currentIdentity,currentSubjectId:current?.subjectId??null,reason,
                ...(!canGroup?{targetId:row.targetId,token}:{})};
            add(row,transition,reason,token);
        }
    }
    return [...groups.values()].map(({targets,...group})=>({...group,targets:[...targets.values()].map(({tokens,...target})=>({...target,tokens:[...tokens]}))}));
}

export async function readEpisodeReferenceReview(api:Api,episodeId:string,targetIds?:string[]){
    if(targetIds!==undefined&&(!targetIds.length||targetIds.some(id=>!identity(id))||new Set(targetIds).size!==targetIds.length))
        throw Error("Specify unique exact Clip identities");
    const raw=await api.post(base(episodeId)+"/review-context",targetIds?{targetIds}:{}) as Snapshot;
    if(raw?.ok!==true||raw.episodeId!==episodeId||!identity(raw.canvasId)||!Number.isSafeInteger(raw.revision)||!Number.isSafeInteger(raw.canvasRevision)||
        raw.mediaSubmitted!==false||raw.mediaAuthorized!==false||!Array.isArray(raw.rows))throw Error("Unverified review context; use the supported Backend");
    const seen=new Set<string>();
    for(const row of raw.rows){
        if(!identity(row.targetId)||seen.has(row.targetId)||!Number.isSafeInteger(row.clipNumber)||row.clipNumber<1||
            targetIds&&!targetIds.includes(row.targetId)||!["unchanged","repairable","author_review","blocked"].includes(row.status)||
            row.authorBasis!==undefined&&(row.status!=="author_review"||!sha(row.authorBasis)||typeof row.prompt!=="string"))throw Error("Review context has ambiguous or invalid Clip identity");
        seen.add(row.targetId);
    }
    if(targetIds&&seen.size!==targetIds.length)throw Error("Review context omits a requested Clip");
    const archives=new Map<string,Archive>();
    for(const row of raw.rows)for(const archive of row.archives??[]){
        if(!identity(archive.storageKey)||archive.verified&&(!sha(archive.sha256)||!identity(archive.mimeType)))throw Error("Invalid archive evidence");
        const previous=archives.get(archive.storageKey);
        if(previous&&canonicalProduction(previous)!==canonicalProduction(archive))throw Error("Conflicting archive evidence; read review context again");
        archives.set(archive.storageKey,archive);
    }
    const groups=groupReviewRows(raw.rows);
    return {...raw,rows:raw.rows.map(({archives:_archives,...row})=>row),groups,
        archives:[...archives.values()].map(archive=>({...archive,
            ...(archive.verified&&archive.sha256&&/^(image|video)\//.test(archive.mimeType??"")?{fetch:{command:"canvas media fetch",storageKey:archive.storageKey,sha256:archive.sha256}}:{})})),
        guidance:{contextOnly:true,grouping:"Common identity transitions; each Clip still needs independent author judgment. Narrative scene != environment asset by default.",
            preserve:"Keep formal script/dialogue, character identity, timing, references and historical media. Change only text necessary for the reviewed conflict; fetch verified old/current pictures to judge visual meaning. Missing evidence is not proof.",
            apply:{command:"canvas refs review-apply --episode ID --plan FILE --edit-only",planSchema:{episodeId,edits:[{targetId:"exact targetId",basis:"exact authorBasis",prompt:"corrected full prompt",reviewedCitations:[{token:"conflicting citation",slotId:"exact current slotId, if retaining this tag after semantic editing"}]}]},
                eligibleTargets:raw.rows.filter(row=>row.authorBasis).map(row=>row.targetId),noImplicitMediaSubmission:true},
            verify:"canvas refs audit --episode ID --details"}};
}

type AuthorEdit={targetId:string;basis:string;prompt:string;reviewedCitations?:{token:string;slotId:string}[]};
export async function applyEpisodeReferenceReview(api:Api,episodeId:string,input:unknown){
    const plan=input as {episodeId?:unknown;edits?:unknown};
    if(!plan||typeof plan!=="object"||Array.isArray(plan)||Object.keys(plan).some(key=>key!=="episodeId"&&key!=="edits")||plan.episodeId!==episodeId||
        !Array.isArray(plan.edits)||!plan.edits.length)throw Error("Expected a reviewed edit-only plan for the exact episode");
    const seen=new Set<string>();
    const edits:AuthorEdit[]=plan.edits.map((row:any)=>{
        if(!row||typeof row!=="object"||Array.isArray(row)||Object.keys(row).some(key=>!["targetId","basis","prompt","reviewedCitations"].includes(key))||
            !identity(row.targetId)||seen.has(row.targetId)||!sha(row.basis)||!identity(row.prompt))throw Error("Invalid semantic edit target, basis or prompt");
        const decisions=row.reviewedCitations;
        if(decisions!==undefined&&(!Array.isArray(decisions)||!decisions.length||decisions.length>200||decisions.some((d:any)=>!d||typeof d!=="object"||Array.isArray(d)||Object.keys(d).some(key=>!["token","slotId"].includes(key))||!identity(d.token)||!identity(d.slotId))||new Set(decisions.map((d:any)=>d.token)).size!==decisions.length))throw Error("Invalid explicit citation review");
        seen.add(row.targetId);return {targetId:row.targetId,basis:row.basis,prompt:row.prompt,...(decisions?{reviewedCitations:decisions}:{})};
    });
    const result=await api.post(base(episodeId)+"/author-apply",{editOnly:true,edits}) as any;
    if(result?.ok!==true||result.episodeId!==episodeId||result.mediaSubmitted!==false||result.mediaAuthorized!==false||
        result.repaired!==edits.length||!Array.isArray(result.targets)||result.targets.length!==edits.length||
        new Set(result.targets.map((row:any)=>row?.targetId)).size!==edits.length||
        result.targets.some((row:any)=>!seen.has(row?.targetId)||!identity(row.nodeId)||!identity(row.segmentId)||!sha(row.promptHash)))
        throw Error("Unverified semantic edit receipt; retry the exact same plan");
    return result;
}
