import { imageStorageKey } from "./reference-storage.js";
import { readLocalImageTarget, type LocalImageTarget } from "./local-image-intent.js";
import { resolveExactSharedIdentity, isSharedKind } from "./shared-identity.js";
/**
 * 全自动流水线「资产参考图」真实写回。
 *
 * 把 POST /canvas/generation 生成的 storageKey 落到两处真值：
 *  1) 分集制作稿 draft/published.director.assets[assetId] —— 资产页缩略图/状态真值
 *     （web/src/pages/drama-studio/studio-cast-panel.tsx deriveGenStatus 读 draft.director.assets）；
 *  2) 画布实体节点 metadata —— characterImages / sceneImage / propImage（供后续 H3 参考图解析）。
 *
 * 与 production.ts 的 selectDirectorResult 最终落点一致，但不要求发布版本、generation log
 * 或 production_task_binding：流水线自建任务只有可核验的 storageKey + media_files 归档文件 + sha256。
 * 不造假数据：媒体必须真实存在，sha256 由文件字节计算。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { isSubjectPromptAssembly } from "@basketikun/canvas-agent/drama/production-contract";
import { commandFingerprint, collaborationError, type CanvasCommit } from "../canvas/collaboration.js";
import type { BackendDatabase } from "../db.js";
import { decodeStoredJson } from "../json-storage.js";
import { withoutDirectorProjection } from "./director.js";
import { entitySubjectPictureBinding } from "./entity-nodes.js";
import { refreshSource } from "./production-edit/contract.js";
import { productionCanvasContext } from "./production-canvas.js";

type Row = Record<string, any>;

export type PipelineAssetImageInput = {
    episodeId: string;
    assetId: string;
    nodeId: string;
    storageKey: string;
    taskId?: string;
    imageId?: string;
    /** 来源真值：前端「上传形象图」走此路由默认 upload；画布收尾对账恢复显式传 canvas。 */
    source?: "upload" | "canvas";
    expectedLocalImage?: {target:LocalImageTarget;fingerprint:string};
};

export type PipelineAssetImageResult = {
    ok: true;
    episodeId: string;
    assetId: string;
    nodeId: string;
    storageKey: string;
    sha256: string;
    revision: number;
    canvasRevision: number;
    projectionPending?: true;
};

const text = (value: unknown) => String(value || "").trim();
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value)
    ? value.filter((item): item is Row => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];

/**
 * 幂等写回：相同 storageKey 重复调用只会更新同一个 selectedResult，不会堆图片。
 * 换图与制作稿一起提交；允许先换到 B 后重新选回 A。
 */
/** 读取该集该资产卡的共享来源（只认 asset_plan/asset_cards 上的 sharedSource）。 */
export function sharedSourceOfAsset(db: BackendDatabase, episodeId: string, assetId: string): { sourceProjectId: string; sourceNodeId: string } | null {
    const row = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as { draft_json?: unknown } | undefined;
    if (!row) return null;
    let draft: Row;
    try { draft = decodeStoredJson<Row>(row.draft_json); } catch { return null; }
    const source = draft?.director?.source as Row | undefined;
    const rows = [...(Array.isArray(source?.asset_plan) ? source!.asset_plan as Row[] : []),
        ...(Array.isArray(source?.asset_cards) ? source!.asset_cards as Row[] : [])];
    const plans=rows.filter(item=>String(item.id||item.asset_id||"")===assetId && item.sharedSource);
    if(!plans.length)return null;
    const kind=String(plans[0].kind||plans[0].asset_kind||"");if(!isSharedKind(kind))throw new Error("共享来源缺少已验证的资产类型");
    const sources=plans.map(item=>resolveExactSharedIdentity(db,{...item.sharedSource,consumerOwner:{kind:"episode",id:episodeId},kind}));
    const first=sources[0];
    if(first.status!=="resolved" || sources.some(r=>r.status!=="resolved" || r.canonical.sourceNodeId!==first.canonical.sourceNodeId || r.canonical.assetId!==first.canonical.assetId))throw new Error("共享资产绑定冲突，未写入图片");
    return {sourceProjectId:first.canonical.sourceProjectId,sourceNodeId:first.canonical.sourceNodeId};
}

export function readArchivedImage(db: BackendDatabase, storageKey: string, prefix: "PIPELINE_ASSET_IMAGE" | "SHARED_ASSET_ADOPT") {
    const media = db.getMediaFile(storageKey);
    if (!media || !fs.existsSync(media.filePath)) throw new Error(`${prefix}_MEDIA_MISSING: 归档媒体不存在 ${storageKey}`);
    const data = fs.readFileSync(media.filePath);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (!media.mimeType?.startsWith("image/") || (media.bytes != null && media.bytes !== data.length)
        || (media.sha256 && media.sha256 !== sha256)) {
        throw new Error(`${prefix}_MEDIA_INVALID: 媒体类型或归档校验不匹配 ${storageKey}`);
    }
    return { media, sha256 };
}

export function bindPipelineAssetImage(db: BackendDatabase, input: PipelineAssetImageInput): PipelineAssetImageResult {
    const episodeId = text(input.episodeId);
    const assetId = text(input.assetId);
    const nodeId = text(input.nodeId);
    const storageKey = text(input.storageKey);
    if (!episodeId || !assetId || !nodeId || !storageKey) throw new Error("PIPELINE_ASSET_IMAGE_INVALID: episodeId/assetId/nodeId/storageKey 必填");

    // 已接共享来源的资产：图片权威在共享画布 canonical 节点，这里改成 adopt，
    // 由派生同步回写各集 director.assets 与 H3 段；直接写分集引用节点会造出第二份真值。
    const sharedSource = sharedSourceOfAsset(db, episodeId, assetId);
    if (sharedSource) {
        if(input.expectedLocalImage)throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 本地资产已接入共享来源");
        const adopted = adoptSharedAssetImage(db, {
            projectId: sharedSource.sourceProjectId, nodeId: sharedSource.sourceNodeId,
            storageKey, taskId: input.taskId, imageId: input.imageId,
        });
        const row = db.db.prepare("SELECT revision FROM episode_productions WHERE episode_id=?").get(episodeId) as { revision?: number } | undefined;
        return { ok: true, episodeId, assetId, nodeId: sharedSource.sourceNodeId, storageKey, sha256: adopted.sha256,
            revision: Number(row?.revision || 0), canvasRevision: adopted.canvasRevision, ...(adopted.projectionPending ? { projectionPending: true } : {}) };
    }

    const { media, sha256 } = readArchivedImage(db, storageKey, "PIPELINE_ASSET_IMAGE");

    const commits: CanvasCommit[] = [];
    db.db.exec("BEGIN IMMEDIATE");
    let result: PipelineAssetImageResult;
    try {
        if(input.expectedLocalImage){
            const {target,fingerprint}=input.expectedLocalImage;
            const current=readLocalImageTarget(db,target);
            if(target.episodeId!==episodeId||target.assetId!==assetId||target.nodeId!==nodeId
                ||current.fingerprint!==fingerprint||current.storageKey&&current.storageKey!==storageKey)
                throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 本地资产或选图已变化，保留原归档");
        }
        result = writeEpisodeAssetImage(db, { ...input, episodeId, assetId, nodeId, storageKey }, media, sha256, commits);
        db.db.exec("COMMIT");
    } catch (error) {
        db.db.exec("ROLLBACK");
        throw error;
    }
    for (const commit of commits) db.notifyCanvasCommit(commit);
    return result;
}

function writeEpisodeAssetImage(db: BackendDatabase, input: PipelineAssetImageInput,
    media: NonNullable<ReturnType<BackendDatabase["getMediaFile"]>>, sha256: string, commits: CanvasCommit[]): PipelineAssetImageResult {
    const { episodeId, assetId, nodeId, storageKey } = input;
    const episode = db.getDramaEpisode(episodeId);
    const canvasId = text(episode?.canvasId);
    if (!canvasId) throw new Error("PIPELINE_ASSET_IMAGE_NO_CANVAS: 分集还没有画布");

    const canvas = db.getCanvasProject(canvasId);
    const node = ((canvas?.nodes as Row[] | undefined) || []).find(item => String(item.id) === nodeId);
    if (!node) throw new Error(`PIPELINE_ASSET_IMAGE_NODE_MISSING: 实体节点不存在 ${nodeId}`);

    const kind = String(node.type || "");
    if (kind !== "character" && kind !== "scene" && kind !== "prop") throw new Error(`PIPELINE_ASSET_IMAGE_NODE_TYPE: 不支持的实体节点类型 ${kind}`);

    const row = db.db.prepare("SELECT revision, draft_json, published_json FROM episode_productions WHERE episode_id=?").get(episodeId) as
        { revision: number; draft_json: unknown; published_json: unknown } | undefined;
    if (!row) throw new Error("PIPELINE_ASSET_IMAGE_PRODUCTION_MISSING: 分集制作稿不存在");
    const draft = decodeStoredJson<Row>(row.draft_json);
    const published = row.published_json == null ? null : decodeStoredJson<Row>(row.published_json);
    if (!draft.director) throw new Error("PIPELINE_ASSET_IMAGE_NO_DIRECTOR: 制作稿还没有导演数据");
    const director = draft.director;
    const plan = [...rows(director.source?.asset_plan), ...rows(director.source?.asset_cards)]
        .find(item => text(item.asset_id || item.id) === assetId);
    const prior = record(director.assets?.[assetId]);
    const binding = record(node.metadata?.productionEntity);
    const entityId = text(plan?.entity_id || plan?.entityId);
    if ((plan?.kind && plan.kind !== kind) || (prior.nodeId && prior.nodeId !== nodeId && !entityId)
        || (binding.kind && (binding.kind !== kind || binding.ownerKind !== "episode" || binding.ownerId !== episodeId
            || (entityId && binding.entityId !== entityId)))) {
        throw new Error("PIPELINE_ASSET_IMAGE_ENTITY_MISMATCH: 资产与实体节点不匹配");
    }

    // Only fill an empty formal binding. Explicit/pinned or borrowed references
    // belong to the source draft and must not be redirected by asset adoption.
    const owner = { kind: "episode" as const, id: episodeId };
    const sourceDraft = record(director.source);
    const subject = rows(sourceDraft.subject_registry).find(item => item.entityRef?.ownerKind === owner.kind
        && item.entityRef?.ownerId === owner.id && item.entityRef?.kind === (kind === "prop" ? "asset" : kind)
        && item.entityRef?.id === entityId);
    const sourceEdit = isSubjectPromptAssembly(sourceDraft) && entityId && binding.entityId === entityId
        && subject && !rows(subject.pictureBindings).length
        ? entitySubjectPictureBinding(sourceDraft, owner, kind, entityId, canvasId, nodeId, assetId)
        : undefined;

    const currentImage = kind === "character"
        ? node.metadata?.characterImages?.[node.metadata.characterPrimaryIndex ?? 0]
        : node.metadata?.[kind === "scene" ? "sceneImage" : "propImage"];
    if (!sourceEdit && currentImage?.storageKey === storageKey && currentImage.sha256 === sha256
        && prior.storageKey === storageKey && prior.sha256 === sha256 && prior.nodeId === nodeId
        && prior.status === "generated" && !prior.inputOutdated) {
        return { ok: true, episodeId, assetId, nodeId, storageKey, sha256, revision: row.revision, canvasRevision: Number(canvas?.revision || 0) };
    }
    if (sourceEdit) {
        sourceDraft.subject_registry = rows(sourceDraft.subject_registry).map(item => item === subject ? sourceEdit.subject : item);
        refreshSource(director);
    }

    const imageId = text(input.imageId) || `pipeline:${text(input.taskId) || "task"}:${storageKey}`;
    const source = input.source || "upload";
    const url = `/media/${encodeURIComponent(storageKey)}`;
    const width = Number(media.width || 0);
    const height = Number(media.height || 0);
    const bytes = Number(media.bytes || 0);
    const mimeType = String(media.mimeType || "image/png");
    const image: Row = {
        id: imageId, status: "success", storageKey, url, content: url, source,
        name: String(node.title || assetId), sha256,
        naturalWidth: width, naturalHeight: height, width, height, bytes, mimeType,
        ...(text(input.taskId) ? { generationTaskId: text(input.taskId) } : {}),
    };

    // 2) 实体节点 metadata：按类型落到 characterImages / sceneImage / propImage。
    const metadata: Row = {
        status: "success", storageKey, content: url, source,
        naturalWidth: width, naturalHeight: height, bytes, mimeType,
        ...(text(input.taskId) ? { generationTaskId: text(input.taskId) } : {}),
    };
    if (kind === "character") {
        // 流水线写回独占 canonical 脸：同一角色的定妆/cast 重 roll 是替换主图，
        // 不是往 characterImages 追加第二张——追加会让旧脸留在卡面、新脸顶主图，脸漂直接可见。
        // 多造型策展走造型表/资产 UI，不走这条写回路径。
        if(input.expectedLocalImage){
            const images=rows(node.metadata?.characterImages);
            const index=Number(node.metadata?.characterPrimaryIndex||0);
            const selected=images[index];
            // First-image repair fills only the selected slot; retain all
            // previously authored outfit IDs, metadata and other image slots.
            const filled={...(selected||{}),...image,id:selected?.id||image.id};
            metadata.characterImages=selected?images.map((row,i)=>i===index?filled:row):[...images,filled];
            metadata.characterPrimaryIndex=selected?index:images.length;
            image.id=filled.id;
        }else{
            metadata.characterImages = [image];
            metadata.characterPrimaryIndex = 0;
        }
    } else if (kind === "scene") {
        metadata.sceneImage = { ...image };
    } else {
        metadata.propImage = { ...image };
    }
    const applied = db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "update_node", id: nodeId, metadata }], {
        // operationId 必须带 episodeId：assetId（如 asset-character-526xuk）跨剧目复用，
        // 只按 assetId+storageKey 会和别的剧目的历史 receipt 撞幂等，导致换图写回被误拒。
        operationId: `pipeline-asset-image:${episodeId}:${assetId}:${storageKey}:${canvas?.revision}`,
        withinTransaction: true, deferredCommits: commits,
        runtimeWrite: true,
        source: { kind: "system", clientId: "pipeline:asset-image", label: "全自动流水线写入资产参考图" },
    }, "delta");

    const selectedResult = {
        imageId: image.id, ...(text(input.taskId) ? { taskId: text(input.taskId) } : {}),
        storageKey, sha256, projectId: canvasId, nodeId, source,
    };
    const writeAsset = (director: Row) => {
        const assets = (director.assets && typeof director.assets === "object" ? director.assets : (director.assets = {})) as Record<string, Row>;
        const prior = assets[assetId] || {};
        const plan = ((Array.isArray(director.source?.asset_plan) ? director.source.asset_plan : []) as Row[])
            .find(item => String(item.asset_id || item.id || "") === assetId);
        assets[assetId] = {
            ...prior, nodeId,
            version: String(prior.version || plan?.version || "v1"),
            storageKey, sha256, status: "generated", inputOutdated: false, selectedResult,
        };
    };
    writeAsset(draft.director);
    if (!input.expectedLocalImage && !sourceEdit && published?.director && String(published.director.sourceHash || "") === String(draft.director.sourceHash || "")) writeAsset(published.director);

    const revision = Number(row.revision || 0) + 1;
    db.db.prepare("UPDATE episode_productions SET revision=?, draft_json=?, published_json=?, updated_at=? WHERE episode_id=?")
        .run(revision,
            JSON.stringify(withoutDirectorProjection(draft as any)),
            published ? JSON.stringify(withoutDirectorProjection(published as any)) : null,
            new Date().toISOString(), episodeId);

    const commit = commits.find(item => item.projectId === canvasId);
    if (commit) (commit.productionUpdates ??= []).push({ entityId: episodeId, revision });
    return { ok: true, episodeId, assetId, nodeId, storageKey, sha256, revision, canvasRevision: Number(applied.revision || 0) };
}

export type SharedAssetImageInput = {
    /** 共享资产画布 projectId（不是分集 canvasId）。 */
    projectId: string;
    /** 共享画布上的 canonical 实体节点（character/scene/prop）。 */
    nodeId: string;
    storageKey: string;
    assetId?: string;
    taskId?: string;
    imageId?: string;
    /** One new ID for each intentional selection; network retransmissions reuse it. */
    operationId?: string;
};

export type SharedAssetImageResult = {
    ok: true;
    projectId: string;
    nodeId: string;
    storageKey: string;
    sha256: string;
    kind: string;
    canvasRevision: number;
    /** Only the consumers committed during the fast path. Pending work survives restart. */
    projectionPending?: true;
    /** An exact previous receipt was recovered, but a later selection is now current. */
    currentSelectionChanged?: true;
    productionUpdates?: Array<{ entityId: string; revision: number; reason?: "shared_asset_sync" }>;
};

/**
 * 共享资产条目 adopt（影策角色详情「从素材库选择（采用并锁定）」的本地真链路）。
 *
 * 复用既有共享资产真值，不另造 promotion：
 *  1) storageKey 必须是真实归档媒体，sha256 由文件字节算（与 bind-image 同一口径）；
 *  2) 把图片写到共享画布的 canonical 节点（characterImages / sceneImage / propImage）；
 *  3) applyCanvasProjectOperations 的派生同步（syncSharedCanvasAssetRecords +
 *     propagateAssetChanges → syncSharedProductionOwners → sharedSubjectPictureMedia /
 *     sharedAssetClipInputOperations）会把新图与 sha256 写进所有消费分集的 director.assets，
 *     并重绑 H3 段的参考图——因此剧情段视频真正按这张图生成。
 *
 * 消费分集的实体节点是 writeThrough 的 sharedAssetReference 引用：canonical 变化经
 * getCanvasProject 的 live projection 即时可见，不在本集复制一份图片（避免双真值）。
 * operationId 绑定具体采用意图；重放原回执不再修改当前主体，A→B→A 属于三次独立意图；
 * 回滚只需重新采用原图，不做删除类破坏操作。
 */
export function adoptSharedAssetImage(db: BackendDatabase, input: SharedAssetImageInput): SharedAssetImageResult {
    const projectId = text(input.projectId);
    const nodeId = text(input.nodeId);
    const storageKey = text(input.storageKey);
    if (!projectId || !nodeId || !storageKey) throw new Error("SHARED_ASSET_ADOPT_INVALID: projectId/nodeId/storageKey 必填");

    const context = productionCanvasContext(db, projectId);
    if (context.role !== "shared-assets") throw new Error("SHARED_ASSET_ADOPT_NOT_SHARED_CANVAS: 目标画布不是共享资产画布");

    const project = db.getCanvasProject(projectId);
    const node = ((project?.nodes as Row[] | undefined) || []).find(item => String(item.id) === nodeId);
    if (!node) throw new Error(`SHARED_ASSET_ADOPT_NODE_MISSING: 共享资产节点不存在 ${nodeId}`);
    const kind = String(node.type || "");
    if (!isSharedKind(kind)) throw new Error(`SHARED_ASSET_ADOPT_NODE_TYPE: 不支持的共享资产节点类型 ${kind}`);

    const exact=()=>resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:projectId},kind,sourceProjectId:projectId,sourceNodeId:nodeId,...(input.assetId?{assetId:input.assetId}:{})});
    const source=exact();
    if(source.status!=="resolved" || source.canonical.sourceNodeId!==nodeId) throw new Error("SHARED_SOURCE_CONFLICT: 目标不是已验证的共享源节点");
    const sql = db.db;
    const revision = Number(project?.revision || 0);
    const currentImage = kind === "character" ? node.metadata?.characterImages?.[Number(node.metadata?.characterPrimaryIndex || 0)]
        : node.metadata?.[kind === "scene" ? "sceneImage" : "propImage"];
    // The caller's optional assetId is proof, not a separate adoption intent. An exact
    // alias, canonical ID and omitted ID resolve to the same authoritative tuple.
    const requestFor=(assetId?:string)=>commandFingerprint({projectId,nodeId,storageKey,assetId,taskId:input.taskId,imageId:input.imageId});
    const requestHash = requestFor(source.canonical.assetId);
    const explicit = text(input.operationId);
    // One generation completion is one intent; interactive clients must supply their own
    // ID to intentionally re-adopt the same archived result after another selection.
    const intent = explicit ? ["client",explicit] : input.taskId ? ["task",input.taskId,projectId,nodeId,storageKey]
        : ["legacy",projectId,nodeId,revision,storageKey];
    const operationId = "pipeline-shared-adopt-v2:" + commandFingerprint(intent);
    const priorRow = sql.prepare("SELECT request_hash,receipt_json FROM shared_library_receipts WHERE operation_id=?").get(operationId);
    // Old clients without intent IDs may replay while their selected media is current.
    // A new choice after A→B uses the new head revision and cannot recover an obsolete A.
    const legacyRow = !explicit && !input.taskId && currentImage?.storageKey === storageKey ? sql.prepare(`SELECT request_hash,receipt_json FROM shared_library_receipts
        WHERE operation_id LIKE 'pipeline-shared-adopt-v2:%' AND json_extract(receipt_json,'$.adoption.projectId')=?
        AND json_extract(receipt_json,'$.adoption.nodeId')=? AND json_extract(receipt_json,'$.adoption.storageKey')=?
        ORDER BY json_extract(receipt_json,'$.adoption.canvasRevision') DESC LIMIT 1`).get(projectId,nodeId,storageKey) : undefined;
    const found = priorRow || legacyRow;
    const decorate = (result:SharedAssetImageResult,current:string|undefined):SharedAssetImageResult => ({
        ...result,
        ...(!!sql.prepare(`SELECT 1 FROM shared_asset_projection_outbox WHERE project_id=? AND node_id=? AND source_revision=? LIMIT 1`)
            .get(result.projectId,result.nodeId,result.canvasRevision) ? {projectionPending:true} : {}),
        ...(current !== result.storageKey ? {currentSelectionChanged:true} : {}),
    });
    if (found) {
        const receipt = JSON.parse(String(found.receipt_json)) as {source?:typeof source.canonical;adoption:SharedAssetImageResult};
        // A previous v2 receipt used the supplied ID rather than its proven canonical
        // form. Replay only when its stored source is still the same identity and the
        // original command fields (including media/task/image) match exactly.
        const sameSource=receipt.source && Object.keys(source.canonical).every(key=>
            receipt.source![key as keyof typeof source.canonical]===source.canonical[key as keyof typeof source.canonical]);
        if (!sameSource || priorRow && priorRow.request_hash!==requestHash) {
            const oldHashes=new Set([requestFor(undefined),requestFor(input.assetId)]);
            if (sameSource && priorRow) {
                const registeredAliases=sql.prepare("SELECT alias_id FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type='asset' AND canonical_asset_id=?")
                    .all(source.canonical.dramaId,kind,source.canonical.assetId);
                for(const a of registeredAliases) oldHashes.add(requestFor(String(a.alias_id)));
                for(const a of db.listSharedAssetRecordsForProject(projectId)) {
                    const proof=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:projectId},kind,sourceProjectId:projectId,sourceNodeId:nodeId,assetId:a.id});
                    if(proof.status==="resolved"&&proof.canonical.assetId===source.canonical.assetId) oldHashes.add(requestFor(a.id));
                }
            }
            if (!sameSource || priorRow && !oldHashes.has(String(priorRow.request_hash)))
                throw collaborationError("OPERATION_ID_REUSED","operationId 已用于另一项图片采用请求");
        }
        return decorate(receipt.adoption,currentImage?.storageKey);
    }
    const { media, sha256 } = readArchivedImage(db, storageKey, "SHARED_ASSET_ADOPT");
    const imageId = text(input.imageId) || `shared-adopt:${text(input.taskId) || "library"}:${storageKey}`;
    const url = `/media/${encodeURIComponent(storageKey)}`;
    const width = Number(media.width || 0), height = Number(media.height || 0);
    const bytes = Number(media.bytes || 0), mimeType = String(media.mimeType || "image/png");
    const image: Row = {
        id: imageId, status: "success", storageKey, url, content: url, source: "canvas",
        name: String(node.title || text(input.assetId) || "共享资产"), sha256,
        naturalWidth: width, naturalHeight: height, width, height, bytes, mimeType,
        ...(text(input.taskId) ? { generationTaskId: text(input.taskId) } : {}),
    };
    const metadata: Row = {
        status: "success", storageKey, content: url, source: "canvas",
        naturalWidth: width, naturalHeight: height, bytes, mimeType,
        ...(text(input.taskId) ? { generationTaskId: text(input.taskId) } : {}),
    };
    if (kind === "character") {
        const history=Array.isArray(node.metadata?.characterImages)?node.metadata.characterImages as Row[]:[];
        const index=history.findIndex(x=>x.storageKey===storageKey);
        // Keep the original gallery result identity when reselecting existing media.
        metadata.characterImages=index<0?[...history,image]:history.map((old,i)=>i===index?{...old,...image,id:old.id || image.id}:old);
        metadata.characterPrimaryIndex=index<0?history.length:index;
    } else if (kind === "scene") {
        metadata.sceneImage = { ...image };
    } else {
        metadata.propImage = { ...image };
    }
    const applied = db.applyCanvasProjectOperations(projectId, revision, [{ type: "update_node", id: nodeId, metadata }], {
        operationId, strictRevision: true,
        runtimeWrite: true,
        persistSharedMediaVersion:(revision)=>{
            const current=exact();
            if(current.status!=="resolved" || current.canonical.assetId!==source.canonical.assetId) throw new Error("SHARED_SOURCE_CONFLICT: 共享源在采用时已变化");
            const {dramaId,assetId}=current.canonical;
            const versionId=`version-${crypto.createHash("sha256").update([projectId,nodeId,storageKey,sha256].join("\0")).digest("hex").slice(0,24)}`;
            const snapshot={title:String(node.title||nodeId),type:kind,width,height,bytes,mimeType,metadata:{...image}};
            db.db.prepare("INSERT OR IGNORE INTO drama_asset_versions(id,drama_id,asset_id,source_project_id,source_node_id,source_version,storage_key,sha256,snapshot_json,evidence,created_at) VALUES(?,?,?,?,?,?,?,?,?,'',?)")
                .run(versionId,dramaId,assetId,projectId,nodeId,revision,storageKey,sha256,JSON.stringify(snapshot),new Date().toISOString());
            // The request receipt is independent from the deduplicated historical media version.
            // It commits with authoritative source and outbox, before any derived delivery.
            const adoption:SharedAssetImageResult = {ok:true,projectId,nodeId,storageKey,sha256,kind,canvasRevision:revision};
            sql.prepare("INSERT INTO shared_library_receipts(operation_id,request_hash,receipt_json) VALUES(?,?,?)")
                .run(operationId,requestHash,JSON.stringify({assetId,source:current.canonical,adoption}));
        },
        source: { kind: "system", clientId: "pipeline:shared-asset-adopt", label: "采用共享资产参考图并锁定" },
    });
    // The source and its outbox are already committed. A deferred consumer failure must not
    // report a failed adoption, skip the version receipt or encourage another generation.
    // Replayed operation receipts can have no fast-path updates: consult the actual pending event.
    return decorate({ ok: true, projectId, nodeId, storageKey, sha256, kind,
        canvasRevision: Number(applied.revision || 0), productionUpdates: applied.productionUpdates || [] },storageKey);
}

/** 从画布节点列表里为资产定位生产实体节点（production-entity-*）。 */
export function findPipelineAssetEntityNode(nodes: unknown, asset: { kind: string; name: string; entityId?: string }): { id: string; type: string } | null {
    const list = Array.isArray(nodes) ? nodes.filter(Boolean) as Row[] : [];
    if (!list.length) return null;
    const kind = String(asset.kind || "");
    const entityId = String(asset.entityId || "").trim();
    if(!entityId)return null;
    const matches=list.filter(node=>node.type===kind && node.metadata?.productionEntity?.entityId===entityId &&
         (!node.metadata.productionEntity.kind||node.metadata.productionEntity.kind===kind));
    const match=matches.length===1?matches[0]:undefined;
    return match ? { id: String(match.id), type: String(match.type) } : null;
}

/** 从生成任务的 task 中取第一张成功媒体 storageKey。 */
export function generatedMediaStorageKey(task: Record<string, any> | null | undefined): string {
    const media = Array.isArray(task?.result?.media) ? task!.result.media as Row[] : [];
    for (const item of media) {
        const key = String(item?.storageKey || "").trim();
        if (key) return key;
    }
    return String(task?.result?.storageKey || "").trim();
}

/**
 * 流水线收尾对账：compile/apply 会从 subject_registry.pictureBindings 重建 director.assets，
 * 而 bind-image 只写了节点 metadata + draft.assets、没写 pictureBindings，导致 assets 在后续
 * 编译阶段被清空。此函数在整集所有阶段跑完后，从画布实体节点上仍存在的图片重新贴回
 * director.assets（此时不再有 compile，写入稳定）。节点图缺失则跳过，不造假。
 */
export function restoreAssetsFromCanvas(db: BackendDatabase, episodeId: string): { restored: number; skipped: number } {
    const episode = db.getDramaEpisode(episodeId);
    const canvasId = text(episode?.canvasId);
    if (!episode || !canvasId) return { restored: 0, skipped: 0 };
    const canvas = db.getCanvasProject(canvasId);
    const nodes = (canvas?.nodes as Row[] | undefined) || [];
    const row = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as { draft_json: unknown } | undefined;
    if (!row?.draft_json) return { restored: 0, skipped: 0 };
    const draft = decodeStoredJson<Row>(row.draft_json);
    const assets = (draft.director?.assets && typeof draft.director.assets === "object" ? draft.director.assets : {}) as Record<string, Row>;
    const plans = (Array.isArray(draft.director?.source?.asset_plan) ? draft.director.source.asset_plan : []) as Row[];
    let restored = 0, skipped = 0;
    for (const plan of plans) {
        const assetId = String(plan.asset_id || plan.id || "").trim();
        if (!assetId) continue;
        // A shared consumer is a read-only projection of the canonical source,
        // not permission to re-adopt an archived cache. Source propagation has
        // its own durable outbox; this legacy recovery route never writes it.
        if (plan.sharedSource || rows(draft.director?.source?.asset_cards)
            .some(card => text(card.id || card.asset_id) === assetId && card.sharedSource)) { skipped += 1; continue; }
        const kind = String(plan.kind || plan.asset_kind || "").trim();
        if (!isSharedKind(kind)) { skipped += 1; continue; }
        const node = findPipelineAssetEntityNode(nodes, {
            kind, name: String(plan.asset_name || plan.name || "").trim(),
            entityId: text(plan.entity_id || plan.entityId || (kind === "prop" ? assetId : "")),
        });
        if (!node) { skipped += 1; continue; }
        const full = nodes.find(n => String(n.id) === node.id);
        const meta = record(full?.metadata);
        const owner = record(meta.productionEntity);
        if (owner.ownerKind !== "episode" || owner.ownerId !== episodeId ||
            meta.sharedAssetReference || meta.sharedAssetOrigin || meta.sharedAssetMissing) { skipped += 1; continue; }
        const image = kind === "character" ? rows(meta.characterImages)[Number(meta.characterPrimaryIndex || 0)] : record(meta[kind + "Image"]);
        const storageKey = imageStorageKey(meta, kind);
        if (!storageKey) { skipped += 1; continue; }
        try {
            const verified = readArchivedImage(db, storageKey, "PIPELINE_ASSET_IMAGE");
            // Do not mistake a different or deleted media cache for a ready image.
            const current = assets[assetId];
            if (current?.storageKey === storageKey && current.sha256 === verified.sha256 && current.nodeId === node.id
                && (current.status === "generated" || current.status === "approved" || current.inputOutdated === true)) { skipped += 1; continue; }
            // This only repairs the asset's *existing* selection. Preserve all
            // gallery entries, pinned reference IDs, and current canvas image.
            const target: LocalImageTarget = { dramaId: text(episode.dramaId), episodeId, assetId, projectId: canvasId, nodeId: node.id, kind };
            const before = readLocalImageTarget(db, target);
            if (before.storageKey !== storageKey) { skipped += 1; continue; }
            bindPipelineAssetImage(db, { episodeId, assetId, nodeId: node.id, storageKey,
                taskId: text(image?.generationTaskId) || undefined, imageId: text(image?.id) || undefined, source: "canvas",
                expectedLocalImage: { target, fingerprint: before.fingerprint } });
            restored += 1;
        } catch { skipped += 1; }
    }
    return { restored, skipped };
}

export type GeneratedAssetWriteBackInput = {
    /** 生成结果实际写入的画布（分集画布或剧目共享资产画布）。 */
    projectId: string;
    nodeId: string;
    storageKey: string;
    taskId?: string;
};

export type GeneratedAssetWriteBackResult =
    | { ok: true; scope: "episode" | "shared"; assetId: string; storageKey: string }
    | { ok: false; reason: string };

/**
 * 画布生成完成的制作资产回写。普通图片任务只把结果写进节点顶层 storageKey，
 * 而制作台资产卡和 H3 参考图解析读的是 draft.assets[assetId] 与实体节点的
 * sceneImage / characterImages / propImage。此函数把两者接到同一份已归档媒体上：
 *  - 分集实体节点 → bindPipelineAssetImage（写制作稿 + 实体节点权威图，标 generated）；
 *  - 共享画布 canonical 节点 → adoptSharedAssetImage（写共享源并经 writeThrough 传播到消费分集）。
 * 没有正式生产实体绑定、类别不符或媒体未归档时明确跳过，不猜资产、不造假图。
 */
function assetIdForEntityNode(db: BackendDatabase, episodeId: string, nodeId: string, entityId: string): string {
    const row = db.db.prepare("SELECT draft_json, published_json FROM episode_productions WHERE episode_id=?")
        .get(episodeId) as { draft_json: unknown; published_json: unknown } | undefined;
    // draft 是当前权威编辑源：published 可能属于旧版本，不能用它把本轮结果写到历史资产卡上。
    for (const raw of [row?.draft_json, row?.published_json]) {
        if (raw == null) continue;
        const director = record(decodeStoredJson<Row>(raw).director);
        // 先按节点身份定位：同一个实体可能有多张资产卡，节点绑定才是唯一落点。
        for (const [id, asset] of Object.entries(record(director.assets))) {
            if (text(record(asset).nodeId) === nodeId) return id;
        }
        const plan = rows(record(director.source).asset_plan)
            .find(item => text(item.entity_id || item.entityId) === entityId || text(item.id || item.asset_id) === entityId);
        if (plan) return text(plan.id || plan.asset_id);
    }
    return "";
}

export function syncGeneratedProductionAssetImage(db: BackendDatabase, input: GeneratedAssetWriteBackInput): GeneratedAssetWriteBackResult {
    const projectId = text(input.projectId), nodeId = text(input.nodeId), storageKey = text(input.storageKey);
    if (!projectId || !nodeId || !storageKey) return { ok: false, reason: "NO_TARGET" };
    const media = db.getMediaFile(storageKey);
    if (!media || !fs.existsSync(media.filePath)) return { ok: false, reason: "MEDIA_MISSING" };

    const node = ((db.getCanvasProject(projectId)?.nodes as Row[] | undefined) || []).find(item => text(item.id) === nodeId);
    if (!node) return { ok: false, reason: "NODE_MISSING" };
    const kind = text(node.type);
    if (!["character", "scene", "prop"].includes(kind)) return { ok: false, reason: "NOT_ENTITY_NODE" };
    const metadata = record(node.metadata);
    const binding = record(metadata.productionEntity);
    // 共享画布 canonical 节点可能只带 productionAssetId，分集正式实体节点必须带 productionEntity 归属。
    const entityId = text(binding.entityId) || text(metadata.productionAssetId);

    const context = productionCanvasContext(db, projectId);
    if (context.role === "shared-assets") {
        adoptSharedAssetImage(db, { projectId, nodeId, storageKey, taskId: text(input.taskId) });
        return { ok: true, scope: "shared", assetId: entityId || nodeId, storageKey };
    }
    if (text(binding.ownerKind) === "episode" && text(binding.ownerId) && entityId) {
        const episodeId = text(binding.ownerId);
        const assetId = assetIdForEntityNode(db, episodeId, nodeId, entityId);
        if (!assetId) return { ok: false, reason: "ASSET_NOT_FOUND" };
        // 同一张图重复回写只更新一次 revision，避免任务重放/重复钩子污染制作稿版本。
        bindPipelineAssetImage(db, { episodeId, assetId, nodeId, storageKey, taskId: text(input.taskId), source: "canvas" });
        return { ok: true, scope: "episode", assetId, storageKey };
    }
    return { ok: false, reason: "NO_PRODUCTION_OWNER" };
}
