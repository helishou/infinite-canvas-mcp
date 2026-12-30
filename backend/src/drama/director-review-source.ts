import type { BackendDatabase } from "../db.js";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { selectedClipProvenance } from "./selected-clip-provenance.js";
import { stableH3Fingerprint } from "../canvas/h3-cache.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import type { TakeLineage } from "./clip-video-versions.js";

/** Share the same selection/provenance gate as final composition. No foreign
 * generation log may be exposed unless its registered inheritance is verified.
 * An adopted/imported archive may have pixels but not a producing model receipt. */
export function resolveDirectorReviewSource(db: BackendDatabase, input: Parameters<typeof selectedClipProvenance>[1]) {
    const provenance = selectedClipProvenance(db,input);
    const {clip} = input;
    const take = selectedH3Take(clip);
    const logId=String(take?.generationLogId||clip.generationLogId||"");
    const log=provenance.eligible&&provenance.state!=="adopted_verified"&&logId?db.getGenerationLog(logId):null;
    const localLog=log?.projectId===input.projectId&&log?.nodeId===input.nodeId&&log?.segmentId===input.segmentId?log:null;
    let takeLineage:(TakeLineage&{sourceArchiveVerified:boolean})|null=null;
    if(provenance.state==="adopted_verified"&&typeof provenance.takeVersion==="number"&&typeof clip.resultStorageKey==="string") {
        const row=db.db.prepare("SELECT provenance_json FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take' AND version=? AND storage_key=?")
            .get(input.episodeId,input.targetId,provenance.takeVersion,clip.resultStorageKey) as {provenance_json?:string}|undefined;
        try{
            const lineage=JSON.parse(row?.provenance_json||"null");
            if(lineage&&["audio_repair","manual_edit"].includes(lineage.kind)&&typeof lineage.sourceStorageKey==="string"&&lineage.sourceStorageKey!==clip.resultStorageKey
                &&typeof lineage.sourceSha256==="string"&&/^[a-f0-9]{64}$/i.test(lineage.sourceSha256)&&typeof lineage.operationId==="string"&&lineage.operationId) {
                const media=db.getMediaFile(lineage.sourceStorageKey);
                takeLineage={kind:lineage.kind,sourceStorageKey:lineage.sourceStorageKey,sourceSha256:lineage.sourceSha256,operationId:lineage.operationId,
                    sourceArchiveVerified:!!media?.mimeType.startsWith("video/")&&selectedVideoArchiveDigest(media)===lineage.sourceSha256};
            }
        }catch{/* Unknown lineage does not create generation evidence. */}
    }
    return {provenance,log,localLog,takeLineage,selectedGenerationLogId:logId||null};
}

type Kind="human"|"model";
const scope=(episodeId:string,kind:Kind)=>"director-review-selected-"+kind+":"+episodeId;
const key=(episodeId:string,targetId:string,selectionIdentity:string,kind:Kind)=>"director-review-selected-"+kind+":"+stableH3Fingerprint([episodeId,targetId,selectionIdentity]);

/** Reviews belong to the destination episode/target/selection, not the generation
 * log (which may be shared by multiple episodes). The latest pointer is separate
 * from the request receipt so replay never replaces a newer observation. */
export function readScopedDirectorReview(db:BackendDatabase,episodeId:string,targetId:string,selectionIdentity:string,kind:Kind,legacy?:unknown):unknown {
    const id=key(episodeId,targetId,selectionIdentity,kind);
    const owner=scope(episodeId,kind);
    const hash=db.getOperationReceiptHash(id,owner);
    return hash?db.getOperationReceipt(id,owner,hash)?.receipt:legacy;
}
export function writeScopedDirectorReview(db:BackendDatabase,episodeId:string,targetId:string,selectionIdentity:string,kind:Kind,receipt:unknown) {
    const id=key(episodeId,targetId,selectionIdentity,kind);
    db.putOperationReceipt(id,scope(episodeId,kind),stableH3Fingerprint(receipt),{receipt});
}
