import { resolveExactSharedIdentity, hasOtherFormalSharedSource, identityAt, sharedNodeAlias, sourceContentRevision, isSharedKind, registerPrimaryEntity, registerSharedIdentity, searchSharedIdentityCandidates } from "../drama/shared-identity.js";
import crypto from "node:crypto";
import { archivedMediaDigest } from "./archived-media-digest.js";
import { entityImageTarget } from "./image-result-slots.js";
import type { Asset, BackendDatabase, CanvasProject } from "../db.js";
import type { CanvasCommandContext, CanvasCommit } from "./collaboration.js";
import { commandFingerprint, collaborationError } from "./collaboration.js";
import type { CanvasOperation } from "./project-ops.js";
import { ensureProductionCanvas } from "../drama/production-canvas.js";
import { directorHash, withoutDirectorProjection } from "../drama/director.js";
import { sharedSubjectPictureMedia } from "../drama/shared-subject-picture.js";
import { sharedAssetClipInputOperations } from "../drama/clip-inputs.js";
import { decodeStoredJson } from "../json-storage.js";
import { iterateRawProjects, readRawProject, readOrderedNodes, readProjectHeader, withProjectRead } from "../stores/canvas-project-storage.js";
import type { EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { productionNodePosition } from "../drama/production-layout-geometry.js";
import { selectSmartImageResult } from "@basketikun/canvas-agent/reference-contract";
import { entityImageField, ENTITY_IMAGE_PROJECTION_FIELDS, normalizeEntityPrimaryMedia, libraryAssetNode, assetField, sameAssetValue, setAssetField, sharedAssetFields, resolveSharedAssetNode, stripSharedAssetContent, type AssetNode, type SharedAssetReference, type SharedAssetSource } from "@basketikun/canvas-agent/shared-asset-reference";

export type AssetWriteCommand = {
    operationId?: string;
    createOnly?: boolean;
    creationIntent?: "automatic-shared-registration" | "manual";
    onReplay?: () => void;
    canvasSource?: { projectId: string; nodeId: string };
    discardLocal?: boolean;
    resolveConflicts?: "local";
    /** Exact external request for replay, before merging with current server state. */
    request?: unknown;
    assetBase?: { title: string; data: Record<string, unknown> };
    withinTransaction?: boolean;
    deferredCommits?: CanvasCommit[];
};
const kinds = new Set(["text", "image", "video", "audio", "character", "scene", "prop"]);
const nodes = (project: CanvasProject | null) => (project?.nodes || []) as AssetNode[];
const sharedProductionNodeKinds = new Set(["character", "scene", "prop"]);
const sharedNodeAssetId = (dramaId: string, nodeId: string) => `shared-${crypto.createHash("sha256").update(`${dramaId}\0${nodeId}`).digest("hex").slice(0, 24)}`;
export function rawProject(db: BackendDatabase, id: string): CanvasProject | null {
    return readRawProject(db.db, id) as CanvasProject | null;
}
export function rawAsset(db: BackendDatabase, id: string): Asset | null {
    return db.getAssetRecord(id);
}
export function sourceOf(asset: Asset | null): SharedAssetSource | undefined { return asset?.metadata?.sharedAssetSource as SharedAssetSource | undefined; }
export const nodeForAsset = libraryAssetNode;

/** Shared role nodes are the canonical library entries; no review/version row is required. */
export function syncSharedCanvasAssetRecords(db: BackendDatabase, projectId: string, project: CanvasProject | null = rawProject(db, projectId), before?: CanvasProject | null) {
    const drama = db.db.prepare("SELECT folder_id FROM drama_projects WHERE shared_asset_canvas_id=?").get(projectId) as { folder_id: string } | undefined;
    if (!drama || !project) return 0;
    const existingByNode = new Map<string, Asset[]>();
    for (const asset of db.listSharedAssetRecordsForProject(projectId)) {
        const source = sourceOf(asset);
        if (source?.dramaId !== drama.folder_id || source.sourceProjectId !== projectId) continue;
        existingByNode.set(source.sourceNodeId, [...(existingByNode.get(source.sourceNodeId) || []), asset]);
    }
    const now = String(project.updatedAt || new Date().toISOString());
    const oldNodes = new Map(nodes(before || null).map(n => [n.id, n]));
    let addedOrUpdated = 0;
    let formalDirector: Record<string, any> | undefined;
    const oldAliases=new Set(db.db.prepare("SELECT alias_id FROM shared_asset_aliases WHERE alias_type='node' AND alias_project_id=?").all(projectId).map(row=>String(row.alias_id)));
    for (const node of nodes(project)) {
        if (!sharedProductionNodeKinds.has(node.type) || node.metadata?.sharedAssetReference) continue;
        if (!isSharedKind(node.type) || node.metadata?.sharedAssetOrigin) continue;
        const old = oldNodes.get(node.id), m = node.metadata || {};
        // Unrelated edits never announce ownership for unclassified legacy nodes.
        if (old && old.title === node.title && sameAssetValue(old.metadata, m)) continue;
        const nodeAssets = existingByNode.get(node.id) || [];
        if (oldAliases.has(node.id)) continue;
        const registry = identityAt(db, projectId, node.id);
        if (registry && (registry.kind !== node.type || registry.state !== "active")) continue;
        // Even a self-declared legacy directory pointer must not promote a projection.
        if (!registry && m.directorNodeRole === "projection") continue;
        if (!registry && m.productionEntity) {
            if (!formalDirector) {
                const draft = db.db.prepare("SELECT draft_json FROM canvas_productions WHERE project_id=?").get(projectId);
                formalDirector = draft ? decodeStoredJson<Record<string, any>>(draft.draft_json)?.director || {} : {};
            }
            if (hasOtherFormalSharedSource(formalDirector!, node, drama.folder_id, projectId, node.type)) continue;
        }
        const preferred = nodeAssets.find(a => a.id === m.sharedLibraryAssetId);
        const explicit = m.productionEntity as {ownerKind?:string;ownerId?:string;kind?:string;entityId?:string}|undefined;
        const formal = explicit?.ownerKind === "canvas" && explicit.ownerId === projectId && explicit.kind === node.type && Boolean(explicit.entityId);
        if (explicit && !formal) continue;
        const existing = registry ? nodeAssets.find(a => a.id === registry.canonical_asset_id) : preferred || (nodeAssets.length === 1 ? nodeAssets[0] : undefined);
        // Pre-existing formal nodes are not automatically primary: a projection's own legacy
        // self-pointer is not evidence that it owns the asset. Let an explicit writer resolve it.
        if (!registry && (!preferred && old && explicit || !existing && nodeAssets.length || m.sharedLibraryAssetId && !preferred)) continue;
        // A layout command may originally create a standalone formal source. Do not silently
        // create another identity if there is an existing primary link to a different node.
        if (formal) {
            const link = db.db.prepare("SELECT canonical_asset_id FROM shared_asset_entity_links WHERE source_drama_id=? AND kind=? AND owner_kind='canvas' AND owner_id=? AND entity_id=? AND role='primary' AND slot=''").get(drama.folder_id,node.type,projectId,explicit!.entityId!);
            if (link && link.canonical_asset_id !== (registry?.canonical_asset_id || existing?.id)) continue;
            if (!registry && !preferred && !existing && nodes(project).some(n => n.id !== node.id && n.type === node.type && n.metadata?.sharedLibraryAssetId && [n.metadata?.productionAssetId, n.metadata?.sharedLibraryAssetId].some(v=>v && v===m.productionAssetId))) continue;
        }
        if (!registry && !preferred && (m.directorNodeRole==="projection" || (m.productionLayoutUnitId || formal && node.id.startsWith("production-entity-")) && !existing && m.directorNodeRole!=="formal-source")) continue;
        const declared=formal && m.directorNodeRole==="formal-source" && typeof m.directorSourceAssetId==="string" ? m.directorSourceAssetId : "";
        const id = registry?.canonical_asset_id || existing?.id || declared || sharedNodeAssetId(drama.folder_id,node.id);
        const held=declared ? db.getAssetRecord(id) : null;
        if(held && (held.dramaId!==drama.folder_id || held.kind!==node.type || sourceOf(held)?.sourceNodeId!==node.id || sourceOf(held)?.sourceProjectId!==projectId))
            throw collaborationError("ASSET_SOURCE_CONFLICT","正式资产已有其他来源；未建立第二个身份");
        const source: SharedAssetSource = { dramaId: drama.folder_id, assetId: id, sourceProjectId: projectId, sourceNodeId: node.id };
        registerSharedIdentity(db,node.type,source,"canvas-source");
        if (registry && old && sourceContentRevision(old)!==sourceContentRevision(node))
            db.db.prepare("UPDATE shared_asset_identities SET source_revision=source_revision+1 WHERE source_project_id=? AND source_node_id=?").run(projectId,node.id);
        if (formal && !m.characterLookOf && !m.lookOf) registerPrimaryEntity(db,node.type,source,explicit!.entityId!);
        if (existing?.kind === node.type && existing.title === String(node.title || "")
            && sameAssetValue(sourceOf(existing), source)) continue;
        db.upsertAssetRecord({
            id, kind: node.type, title: String(node.title || ""), coverUrl: "", tags: existing?.tags || [],
            folderId: existing?.folderId || null, dramaId: drama.folder_id, source: existing?.source || "production-shared", note: existing?.note || null,
            data: {}, metadata: { ...existing?.metadata, projectId, nodeId: node.id, sharedAssetSource: source },
            createdAt: existing?.createdAt || now, updatedAt: now,
        });
        addedOrUpdated++;
    }
    return addedOrUpdated;
}

/**
 * 为缺失规范 ID 的共享生产节点回填 sharedLibraryAssetId（幂等，可重复执行）。
 *
 * 经“图片生成→提为道具/角色”进入共享库的节点不走 writeDramaAsset 的存入回写（见 580-581
 * 的 else 分支），syncSharedCanvasAssetRecords 也只建资产记录、不回写节点，于是节点缺
 * sharedLibraryAssetId。前端 sharedIdentity 只能回退裸节点 ID，与分集 asset_plan 引用的
 * 库 ID 对不上，同一资产在资产库裂成两张卡（场景有跨源去重兜底，道具/角色没有）。
 *
 * 回写规则：仅当派生规范 ID sharedNodeAssetId(dramaId, nodeId) 确有指向该节点的资产记录时
 * 才补写，保证不产生孤儿引用；记录用旧 SHARED_… ID（与派生 ID 不一致）的节点跳过、留待
 * 人工判定。已带任一显式身份字段的节点跳过。
 */
export function backfillCanonicalSharedLibraryAssetIds(db: BackendDatabase): number {
    const explicitIdentity = (md: Record<string, unknown> | undefined): string => {
        const meta = md || {};
        for (const field of ["productionAssetId", "characterAssetId", "sceneAssetId", "assetId", "sharedLibraryAssetId"]) {
            const value = String(meta[field] || "").trim();
            if (value) return value;
        }
        const entity = meta.productionEntity as Record<string, unknown> | undefined;
        return String(entity?.entityId || "").trim();
    };
    const dramas = db.db.prepare("SELECT folder_id, shared_asset_canvas_id AS canvasId FROM drama_projects WHERE shared_asset_canvas_id IS NOT NULL AND shared_asset_canvas_id <> ''").all() as Array<{ folder_id: string; canvasId: string }>;
    let written = 0;
    for (const drama of dramas) {
        const project = rawProject(db, drama.canvasId);
        if (!project) continue;
        const operations: CanvasOperation[] = [];
        for (const node of nodes(project)) {
            if (!sharedProductionNodeKinds.has(node.type)) continue;
            const metadata = (node.metadata || {}) as Record<string, unknown>;
            if (metadata.sharedAssetReference || explicitIdentity(metadata) || sharedNodeAlias(db, drama.canvasId, node.id).length) continue;
            const nodeId = String(node.id);
            const canonicalId = sharedNodeAssetId(drama.folder_id, nodeId);
            const record = rawAsset(db, canonicalId);
            const source = sourceOf(record);
            if (!record || source?.sourceProjectId !== drama.canvasId || source?.sourceNodeId !== nodeId) continue;
            operations.push({ type: "update_node", id: nodeId, metadata: { sharedLibraryAssetId: canonicalId } });
            written++;
        }
        if (operations.length) {
            db.applyCanvasProjectOperations(drama.canvasId, undefined, operations, { runtimeWrite: true, source: { clientId: "system:shared-library-backfill", kind: "system", label: "回填共享资产规范 ID" } });
        }
    }
    return written;
}

/**
 * A shared source node is one library item even when old writes left multiple asset IDs
 * pointing at it. Keep the row referenced by the source node when projecting list views;
 * the other IDs remain readable for existing production references.
 */
export function canonicalSharedAssetIds(db: BackendDatabase, entries: Array<{ id: string; kind?: string; metadata?: Record<string, unknown>; createdAt?: string }>) {
    const groups = new Map<string, Array<{ id: string; metadata?: Record<string, unknown>; createdAt?: string }>>();
    const visibleIds = new Set(entries.map(entry => entry.id));
    const aliasNodes = new Map<string, Set<string>>();
    for (const entry of entries) {
        const source = entry.metadata?.sharedAssetSource as SharedAssetSource | undefined;
        if (!source?.dramaId || !source.sourceProjectId || !source.sourceNodeId) continue;
        // A physical-node alias must agree with the directory identity too. Hide
        // it only when the canonical entry is present in this filtered list.
        const kind = entry.kind;
        if (!aliasNodes.has(source.sourceProjectId)) aliasNodes.set(source.sourceProjectId,new Set(db.db.prepare(
            "SELECT alias_id FROM shared_asset_aliases WHERE alias_type='node' AND alias_project_id=?").all(source.sourceProjectId).map(row=>String(row.alias_id))));
        if (kind && isSharedKind(kind) && aliasNodes.get(source.sourceProjectId)!.has(source.sourceNodeId)) {
            const r = resolveExactSharedIdentity(db, { consumerOwner: { kind: "canvas", id: source.sourceProjectId }, kind, ...source });
            if (r.status === "resolved" && r.canonical.assetId !== entry.id && visibleIds.has(r.canonical.assetId)) {
                visibleIds.delete(entry.id);
                continue;
            }
        }
        const key = `${source.dramaId}\0${source.sourceProjectId}\0${source.sourceNodeId}`;
        groups.set(key, [...(groups.get(key) || []), entry]);
    }

    const projectCache = new Map<string, CanvasProject | null>();
    for (const group of groups.values()) {
        if (group.length < 2) continue;
        const source = group[0].metadata?.sharedAssetSource as SharedAssetSource;
        if (!projectCache.has(source.sourceProjectId)) projectCache.set(source.sourceProjectId, rawProject(db, source.sourceProjectId));
        const node = nodes(projectCache.get(source.sourceProjectId) || null).find(item => item.id === source.sourceNodeId);
        const registered = identityAt(db,source.sourceProjectId,source.sourceNodeId);
        if (!node) continue; // No live source: display preserved legacy placeholders.
        const preferredId = registered?.canonical_asset_id || String(node?.metadata?.sharedLibraryAssetId || "");
        const preferred = group.find(entry => entry.id === preferredId);
        if (!preferred) continue; // Unproven legacy rows must remain visible, never pick oldest.
        for (const entry of group) if (entry.id !== preferred.id) visibleIds.delete(entry.id);
    }
    return visibleIds;
}

export function effectiveSourceNode(node: AssetNode, kind: string): AssetNode {
    if (entityImageField(node.type) && node.metadata) {
        return { ...node, metadata: normalizeEntityPrimaryMedia(node.type, node.metadata) };
    }
    if (node.type !== "config" || node.metadata?.smart !== true || kind !== "image") return node;
    const selected = selectSmartImageResult(node.metadata, { mode: "node_selection" });
    const metadata = node.metadata || {};
    // 生产链路只把唯一成功结果记在智能节点顶层的 storageKey/generationTaskId 上，
    // `images` 可能一直是空数组。这里必须与 validateDirectorMedia 的同类适配保持一致，
    // 否则只要有一张这样的共享图，整次共享画布写入都会因这一张图失败。
    const provenSingleton = metadata.status === "success" && metadata.storageKey
        ? { content: metadata.content || metadata.url || "", storageKey: metadata.storageKey, naturalWidth: metadata.naturalWidth,
            naturalHeight: metadata.naturalHeight, bytes: metadata.bytes, mimeType: metadata.mimeType }
        : undefined;
    const image = (selected.image || provenSingleton) as { content?: string; url?: string; storageKey?: string; naturalWidth?: number; width?: number; naturalHeight?: number; height?: number; bytes?: number; mimeType?: string } | undefined;
    if (!image) {
        if (selected.error) throw new Error(selected.error);
        return { ...node, type: kind };
    }
    return { ...node, type: kind, metadata: { ...metadata, content: image.content || image.url || "", storageKey: image.storageKey, naturalWidth: image.naturalWidth || image.width, naturalHeight: image.naturalHeight || image.height, bytes: image.bytes, mimeType: image.mimeType } };
}
function missingSharedSourceAsset(asset: Asset, reason: "source_project_missing" | "source_node_missing"): Asset {
    const metadata = { ...asset.metadata, sharedAssetMissing: true, sharedAssetMissingReason: reason };
    if (asset.kind === "scene") return {
        ...asset, coverUrl: "", metadata,
        data: { ...asset.data, name: asset.title, description: "", image: { url: "", storageKey: "", name: asset.title, width: 0, height: 0, bytes: 0, mimeType: "" }, colorPalette: [], colorCardPrompt: "" },
    };
    if (asset.kind === "character") return {
        ...asset, coverUrl: "", metadata,
        data: { ...asset.data, name: asset.title, englishName: "", description: "", voice: "", voiceName: "", voiceDescription: "", voiceAssetId: "", images: [] },
    };
    if (asset.kind === "prop") return {
        ...asset, coverUrl: "", metadata,
        data: { ...asset.data, name: asset.title, description: "", image: { url: "", storageKey: "", name: asset.title, width: 0, height: 0, bytes: 0, mimeType: "" } },
    };
    return { ...asset, coverUrl: "", metadata };
}
/** Read raw, not recursively projected, sources; only a missing project returns null. */
function sourceNodes(db: BackendDatabase, projectId: string, ids: string[]): AssetNode[] | null {
    return withProjectRead(db.db, () => readProjectHeader(db.db, projectId)
        ? readOrderedNodes(db.db, projectId, ids.filter(id => typeof id === "string")) as AssetNode[]
        : null);
}

export function projectAsset(db: BackendDatabase, asset: Asset): Asset {
    const source = sourceOf(asset);
    if (!source) return asset;
    // Same historical directory ID remains readable, but its displayed content
    // must follow the verified source, never the stale physical projection.
    const redirected = isSharedKind(asset.kind) && sharedNodeAlias(db, source.sourceProjectId, source.sourceNodeId).length > 0;
    const target = redirected ? sharedReferenceAddress(db, asset.kind, source) : source.sourceNodeId;
    if (!target) return missingSharedSourceAsset(asset, "source_node_missing");
    const selected = sourceNodes(db, source.sourceProjectId, [target]);
    if (!selected) return missingSharedSourceAsset(asset, "source_project_missing");
    const node = selected[0];
    if (!node) return missingSharedSourceAsset(asset, "source_node_missing");
    const m = effectiveSourceNode(node, asset.kind).metadata || {};
    let data: Record<string, any> = {};
    if (asset.kind === "character") data = { name: m.characterName || node.title, englishName: m.characterEnglishName || "", description: m.characterDescription || "", images: m.characterImages || [], primaryIndex: m.characterPrimaryIndex || 0, aliases: Array.isArray(m.characterAliases) ? m.characterAliases : [], role: String(m.characterRole || ""), voice: m.characterVoiceUrl || "", voiceName: m.characterVoiceName || "", voiceDescription: m.characterVoiceDescription || "", voiceStorageKey: m.characterVoiceStorageKey, voiceAssetId: m.characterVoiceAssetId || "" };
    else if (asset.kind === "scene") data = { name: m.sceneName || node.title, description: m.sceneDescription || "", image: m.sceneImage || { url: "", storageKey: "", name: node.title || "", width: 0, height: 0, bytes: 0, mimeType: "" }, colorCard: m.sceneColorCard, colorPalette: m.sceneColorPalette, colorCardPrompt: m.sceneColorCardPrompt || "" };
    else if (asset.kind === "prop") data = { name: m.propName || node.title, description: m.propDescription || "", image: m.propImage || { url: "", storageKey: "", name: node.title || "", width: 0, height: 0, bytes: 0, mimeType: "" } };
    else if (asset.kind === "text") data = { content: m.content || "" };
    else data = { ...(asset.kind === "image" ? { dataUrl: m.content || "" } : { url: m.content || "" }), storageKey: m.storageKey, width: m.naturalWidth, height: m.naturalHeight, bytes: m.bytes, mimeType: m.mimeType, durationMs: m.durationMs };
    const coverUrl = ["image", "character", "scene", "prop"].includes(asset.kind) ? String(m.content || "") : asset.coverUrl;
    return { ...asset, title: node.title || "", data, coverUrl, ...(redirected ? { metadata: { ...asset.metadata, sharedAssetHistoricalAlias: true } } : {}) };
}
/** Resolve all four identity fields before reading or writing reference content.
 * Old ordinary-canvas imports can still be read, but a conflicting formal alias
 * must never fall back to its former physical node. */
function sharedReferenceAddress(db: BackendDatabase, kind: string, ref: SharedAssetSource): string | null {
    if (!isSharedKind(kind)) return ref.sourceNodeId;
    const entry=identityAt(db,ref.sourceProjectId,ref.sourceNodeId);
    if(entry?.state==="active" && entry.kind===kind && entry.source_drama_id===ref.dramaId && entry.canonical_asset_id===ref.assetId)
        return ref.sourceNodeId;
    const exact=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:ref.sourceProjectId},kind,
        dramaId:ref.dramaId,assetId:ref.assetId,sourceProjectId:ref.sourceProjectId,sourceNodeId:ref.sourceNodeId});
    if(exact.status==="resolved")return exact.canonical.sourceNodeId;
    const old=exact.status==="forbidden" && !entry ? db.getAssetRecord(ref.assetId) : null;
    const prior=sourceOf(old);
    const legacy=prior && old?.kind===kind && old.dramaId===ref.dramaId &&
         prior.dramaId===ref.dramaId && prior.assetId===ref.assetId && prior.sourceProjectId===ref.sourceProjectId && prior.sourceNodeId===ref.sourceNodeId;
    return legacy ? ref.sourceNodeId : null;
}
export function resolveProjectAssets(db: BackendDatabase, project: CanvasProject): CanvasProject {
    // Batch references by source canvas, then project each consumer with its own
    // edits and type. No full source canvas or per-reference linear search.
    const requested = new Map<string, Set<string>>();
    for (const node of nodes(project)) {
        const ref = node.metadata?.sharedAssetReference as SharedAssetReference | undefined;
        if (!ref) continue;
        let ids = requested.get(ref.sourceProjectId);
        if (!ids) requested.set(ref.sourceProjectId, ids = new Set());
        ids.add(ref.sourceNodeId);
    }
    const sources = new Map<string, Map<string, AssetNode>>();
    for (const [projectId, ids] of requested) {
        const selected = sourceNodes(db, projectId, [...ids]) || [];
        sources.set(projectId, new Map(selected.map(node => [node.id, node])));
    }
    const verified=new Map<string,string|null>();
    const aliases = new Map(db.db.prepare(`SELECT a.alias_id,i.source_node_id,i.state
        FROM shared_asset_aliases a JOIN shared_asset_identities i
            ON a.source_drama_id=i.source_drama_id AND a.kind=i.kind AND a.canonical_asset_id=i.canonical_asset_id
        WHERE a.alias_type='node' AND a.alias_project_id=?`).all(project.id).map(row=>[String(row.alias_id),row]));
    return { ...project, nodes: nodes(project).map(node => {
        const ref = node.metadata?.sharedAssetReference as SharedAssetReference | undefined;
        if (!ref) {
            // Preserve historical content and geometry. Existing consumer refs
            // follow the canonical source through the exact registry.
            const alias=aliases.get(node.id);
            if (alias) return {...node,metadata:{...node.metadata,sharedAssetHistoricalAlias:alias.state==="active"
                ? {sourceProjectId:project.id,sourceNodeId:String(alias.source_node_id)} : true}};
            const field = entityImageField(node.type);
            const m = node.metadata;
            // Keep empty, uninitialized cards unchanged. Only project stored media.
            if (field && m && (m[field] || m.content || m.storageKey || node.type === "scene" && m.sceneImages?.length === 1)) {
                return effectiveSourceNode(node, node.type);
            }
            return node;
        }
        let source = sources.get(ref.sourceProjectId)?.get(ref.sourceNodeId);
        if(isSharedKind(node.type)) {
            const key=JSON.stringify([node.type,ref.dramaId,ref.assetId,ref.sourceProjectId,ref.sourceNodeId]);
            if(!verified.has(key)) verified.set(key,sharedReferenceAddress(db,node.type,ref));
            const target=verified.get(key);
            source=target ? (target===ref.sourceNodeId ? source : sourceNodes(db,ref.sourceProjectId,[target])?.[0]) : undefined;
        }
        return source ? resolveSharedAssetNode(node, effectiveSourceNode(source, node.type)) : { ...node, metadata: { ...node.metadata, sharedAssetMissing: true } };
    }) };
}
export function stripProjectAssets(project: CanvasProject): CanvasProject {
    return {...project,nodes:nodes(project).map(node=>{
        const stripped=stripSharedAssetContent(node);
        if (!stripped.metadata?.sharedAssetHistoricalAlias) return stripped;
        const metadata={...stripped.metadata}; delete metadata.sharedAssetHistoricalAlias;
        return {...stripped,metadata};
    })};
}
/** Verify both source coordinates and identity. Alias recognition is read-only. */
export function sharedProjectionMatches(db: BackendDatabase, source: SharedAssetSource, candidate: unknown, kind: string): boolean {
    const ref = candidate as Partial<SharedAssetSource> | undefined;
    if (!ref || ref.dramaId !== source.dramaId || ref.sourceProjectId !== source.sourceProjectId
        || !ref.assetId || !ref.sourceNodeId) return false;
    const exact = source.sourceNodeId === ref.sourceNodeId && source.assetId === ref.assetId;
    const row = identityAt(db, source.sourceProjectId, source.sourceNodeId);
    if (row && (row.state !== "active" || row.kind !== kind)) return false;
    if (!isSharedKind(kind)) return exact && db.getAssetRecord(source.assetId)?.kind === kind;
    if (exact && row?.kind === kind && row.canonical_asset_id === source.assetId && row.source_drama_id === source.dramaId) return true;
    const resolved = resolveExactSharedIdentity(db, { consumerOwner: { kind: "canvas", id: source.sourceProjectId }, kind,
        dramaId: ref.dramaId, assetId: ref.assetId, sourceProjectId: ref.sourceProjectId, sourceNodeId: ref.sourceNodeId });
    return resolved.status === "resolved" && resolved.canonical.assetId === source.assetId
        && resolved.canonical.sourceProjectId === source.sourceProjectId && resolved.canonical.sourceNodeId === source.sourceNodeId;
}

/** Only one durable event per verified physical source, even when the directory still has old ID aliases. */
export function sharedProjectionRecords(db: BackendDatabase, projectId: string) {
    return db.listSharedAssetRecordsForProject(projectId).filter(asset => {
        const source = sourceOf(asset);
        if (!source || source.sourceProjectId !== projectId || source.assetId !== asset.id) return false;
        const row = identityAt(db, projectId, source.sourceNodeId);
        if (row) return row.state === "active" && row.canonical_asset_id === asset.id && row.source_drama_id === source.dramaId;
        if (isSharedKind(asset.kind)) {
            const proof = resolveExactSharedIdentity(db, { consumerOwner: { kind: "canvas", id: projectId }, kind: asset.kind, ...source });
            return proof.status === "resolved" && proof.canonical.assetId === asset.id && proof.canonical.sourceNodeId === source.sourceNodeId;
        }
        return true;
    });
}

/** Physical and explicitly registered historical node addresses for an authoritative source. */
export function sharedProjectionNodeIds(db: BackendDatabase, source: SharedAssetSource) {
    const aliases = db.db.prepare(`SELECT alias_id FROM shared_asset_aliases WHERE source_drama_id=? AND alias_type='node'
        AND alias_project_id=? AND canonical_asset_id=?`).all(source.dramaId, source.sourceProjectId, source.assetId);
    return [source.sourceNodeId, ...aliases.map(row => String(row.alias_id))];
}

export function assetConsumers(db: BackendDatabase, source: SharedAssetSource, verifiedOnly = false) {
    // Broad candidate selection deliberately remains conservative for deletion. Projection uses the
    // same candidate set but verifies all four IDs before touching an actual dependent node.
    const nodeIds = JSON.stringify(sharedProjectionNodeIds(db, source));
    const assetIds = JSON.stringify([source.assetId, ...db.db.prepare(`SELECT alias_id FROM shared_asset_aliases
        WHERE source_drama_id=? AND alias_type='asset' AND canonical_asset_id=?`).all(source.dramaId, source.assetId).map(row => String(row.alias_id))]);
    const rows = db.db.prepare(`SELECT p.id AS projectId, COALESCE(json_extract(p.data_json,'$.title'),p.id) AS title,
        n.node_id AS nodeId, json_extract(n.node_json,'$.type') AS kind,
        COALESCE(json_extract(n.node_json,'$.metadata.sharedAssetReference'),json_extract(n.node_json,'$.metadata.sharedAssetOrigin')) AS pointer
        FROM canvas_projects p JOIN canvas_nodes n ON n.project_id=p.id
        WHERE ((json_extract(n.node_json,'$.metadata.sharedAssetReference.assetId') IN (SELECT value FROM json_each(?))
            AND json_extract(n.node_json,'$.metadata.sharedAssetReference.dramaId')=?)
            OR (json_extract(n.node_json,'$.metadata.sharedAssetReference.sourceProjectId')=?
            AND json_extract(n.node_json,'$.metadata.sharedAssetReference.sourceNodeId') IN (SELECT value FROM json_each(?)))
            OR (json_extract(n.node_json,'$.metadata.sharedAssetOrigin.sourceProjectId')=?
            AND json_extract(n.node_json,'$.metadata.sharedAssetOrigin.sourceNodeId') IN (SELECT value FROM json_each(?))))`)
        .all(assetIds, source.dramaId, source.sourceProjectId, nodeIds, source.sourceProjectId, nodeIds);
    return rows.filter(row => !verifiedOnly || (row.pointer && sharedProjectionMatches(db,source,JSON.parse(String(row.pointer)),String(row.kind))))
        .map(row => ({projectId:String(row.projectId),title:String(row.title),nodeId:String(row.nodeId)}));
}
/** A current node disappearing does not erase a draft, published snapshot or frozen engine input. */
function productionReferencesSource(db:BackendDatabase, source:SharedAssetSource, excludeOwnDraft = false):boolean {
    const found=(value:unknown):boolean=>{
        if (!value || typeof value!=="object") return false;
        if (Array.isArray(value)) return value.some(found);
        const o=value as Record<string,unknown>;
        if ((o.sourceProjectId===source.sourceProjectId && o.sourceNodeId===source.sourceNodeId) ||
            (o.projectId===source.sourceProjectId && o.nodeId===source.sourceNodeId)) return true;
        return Object.values(o).some(found);
    };
    // These checks are intentionally deletion-only. Limit the candidate records to this
    // drama rather than doing a global name/substring search or decoding on every list.
    if (db.db.prepare("SELECT 1 FROM production_clip_source_dependencies WHERE source_project_id=? AND source_node_id=? LIMIT 1")
        .get(source.sourceProjectId,source.sourceNodeId)) return true;
    const active = db.db.prepare("SELECT input_json,params_json FROM tasks WHERE status NOT IN ('success','succeeded','failed','cancelled','canceled','completed')");
    for (const row of active.iterate()) for (const value of Object.values(row))
        if (value != null && found(decodeStoredJson(value))) return true;
    const owners=[
        {prefix:"episode",column:"episode_id",sql:"SELECT id FROM drama_episodes WHERE drama_id=?"},
        {prefix:"canvas",column:"project_id",sql:"SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?"},
        {prefix:"scene",column:"scene_id",sql:"SELECT id FROM drama_scene_instances WHERE drama_id=?"},
    ];
    for(const {prefix,column,sql} of owners) {
        for(const [suffix,fields] of [["productions","draft_json,published_json"],["production_versions","snapshot_json"],["production_batches","execution_snapshot_json,plan_json,submitted_json"]] as const) {
            const selected = excludeOwnDraft && prefix === "canvas" && suffix === "productions" ? "published_json" : fields;
            const q=db.db.prepare(`SELECT ${selected} FROM ${prefix}_${suffix} WHERE ${column} IN (${sql})`);
            for(const row of q.iterate(source.dramaId))for(const value of Object.values(row)){
                if(value!=null && found(decodeStoredJson(value)))return true;
            }
        }
    }
    return false;
}
function assertUnused(db: BackendDatabase, source: SharedAssetSource, excludeOwnDraft = false) {
    const consumers = assetConsumers(db, source);
    if (consumers.length) throw Object.assign(collaborationError("ASSET_IN_USE", `资产仍被画布引用：${[...new Set(consumers.map(c => c.title))].join("、")}`), { consumers });
    // Deletion is conservative even when a malformed reference is not safe to project.
    const rawReference=db.db.prepare(`SELECT 1 FROM canvas_nodes WHERE
        (json_extract(node_json,'$.metadata.sharedAssetReference.sourceProjectId')=? AND json_extract(node_json,'$.metadata.sharedAssetReference.sourceNodeId')=?)
        OR (json_extract(node_json,'$.metadata.sharedAssetReference.dramaId')=? AND json_extract(node_json,'$.metadata.sharedAssetReference.assetId')=?) LIMIT 1`)
        .get(source.sourceProjectId,source.sourceNodeId,source.dramaId,source.assetId);
    if (rawReference) throw collaborationError("ASSET_IN_USE","共享素材仍有未核实的画布引用");
    const durable = db.db.prepare("SELECT 1 FROM drama_asset_versions WHERE drama_id=? AND source_project_id=? AND source_node_id=? LIMIT 1").get(source.dramaId,source.sourceProjectId,source.sourceNodeId);
    const aliases = db.db.prepare("SELECT alias_id FROM shared_asset_aliases WHERE source_drama_id=? AND canonical_asset_id=?").all(source.dramaId,source.assetId);
    if (durable || aliases.length || productionReferencesSource(db,source,excludeOwnDraft)) throw collaborationError("ASSET_IN_USE","共享素材保留有历史版本或旧来源映射，不能删除");

}
function containsExactValue(value: unknown, expected: string): boolean {
    if (value === expected) return true;
    if (Array.isArray(value)) return value.some(item => containsExactValue(item, expected));
    if (!value || typeof value !== "object") return false;
    return Object.entries(value as Record<string, unknown>).some(([key, child]) => key === expected || containsExactValue(child, expected));
}
/** Current source references, excluding append-only receipts/history that intentionally retain old asset IDs. */
function hasCurrentAssetIdReference(db: BackendDatabase, assetId: string): boolean {
    for (const project of iterateRawProjects(db.db) as Iterable<CanvasProject>) try { if (containsExactValue(project, assetId)) return true; } catch { return true; }
    for (const row of db.db.prepare("SELECT draft_json,published_json FROM episode_productions").all() as Array<{ draft_json: unknown; published_json: unknown }>) {
        for (const data of [row.draft_json, row.published_json]) {
            if (data == null) continue;
            try { if (containsExactValue(decodeStoredJson(data), assetId)) return true; } catch { return true; }
        }
    }
    return false;
}
export function validateAssetOperation(db: BackendDatabase, projectId: string, project: CanvasProject, operation: CanvasOperation, context?: CanvasCommandContext) {
    const node = nodes(project).find(n => n.id === (operation.id || operation.nodeId));
    const touches = operation.type === "delete_node" && Array.isArray(operation.ids)
        ? operation.ids.map(String) : [String(operation.id || operation.nodeId || (operation.target as {nodeId?:string}|undefined)?.nodeId || "")];
    for (const id of touches.filter(Boolean)) {
        if (!sharedNodeAlias(db, projectId, id).length) continue;
        // Keep the historical physical node available for frozen receipts. Geometry
        // may still move, but identity, content, images and generation are not editable.
        const patch = operation.patch as Record<string, unknown> | undefined;
        const geometryOnly = operation.type === "update_node" && !operation.metadata && !operation.metadataDelete
            && patch && Object.keys(patch).every(k => ["position", "width", "height", "zIndex", "selected"].includes(k));
        if (!geometryOnly && operation.type!=="select_nodes") throw collaborationError("SHARED_SOURCE_CONFLICT", "历史共享节点已建立来源映射，请在权威源节点编辑");
    }
    if (operation.type==="add_node" && operation.metadata && typeof operation.metadata==="object") {
        delete (operation.metadata as Record<string,unknown>).sharedAssetHistoricalAlias;
    }
    if (context?.runtimeWrite) return;
    if (operation.type === "delete_node") {
        const targets = new Set(Array.isArray(operation.ids) ? operation.ids.map(String) : [String(operation.id || "")]);
        for (const target of nodes(project).filter(item => targets.has(item.id) && sharedProductionNodeKinds.has(item.type))) {
            if (db.db.prepare("SELECT id FROM tasks WHERE project_id=? AND node_id=? AND status IN ('queued','running','awaiting_confirmation') LIMIT 1").get(projectId, target.id))
                throw collaborationError("ASSET_RUN_ACTIVE", `「${target.title || target.id}」仍有生成任务，请先停止任务`);
        }
        for (const asset of db.listSharedAssetRecordsForProject(projectId)) {
            const source = sourceOf(asset);
            if (source?.sourceProjectId !== projectId || !targets.has(source.sourceNodeId)) continue;
            const binding = nodes(project).find(n => n.id === source.sourceNodeId)?.metadata?.productionEntity as Record<string, unknown> | undefined;
            // The source's own current registration is removed by syncEntityNodeEdits
            // in this same transaction. Every other reference and all frozen history
            // are still checked, and retirement rechecks the updated draft before commit.
            assertUnused(db, source, binding?.ownerKind === "canvas" && binding.ownerId === projectId);
        }
    }
    const metadata = operation.metadata as Record<string, any> | undefined;
    if (db.db.prepare("SELECT 1 FROM drama_projects WHERE shared_asset_canvas_id=?").get(projectId)) {
        const protectedKeys=["directorNodeRole","directorSourceAssetId","sharedLibraryAssetId","productionAssetId","productionAssetKind","sharedAssetSource","sharedAssetOrigin","sharedAssetHistoricalAlias"];
        const patched=(operation.patch as {metadata?:Record<string,unknown>}|undefined)?.metadata;
        for(const k of protectedKeys) if ((operation.metadataDelete as string[]||[]).includes(k) ||
            [metadata,patched].some(fields=>fields && Object.hasOwn(fields,k) && !sameAssetValue(fields[k],node?.metadata?.[k]))) throw new Error("共享资产身份由 Backend 维护");
    }
    const changedRef = metadata?.sharedAssetReference;
    const ref = node?.metadata?.sharedAssetReference as SharedAssetReference | undefined;
    if ((operation.metadataDelete as string[] || []).some(key => key === "sharedAssetReference" || key === "sharedLibraryAssetId") || metadata?.sharedLibraryAssetId !== undefined && metadata.sharedLibraryAssetId !== node?.metadata?.sharedLibraryAssetId) throw new Error("共享资产身份由 Backend 维护");
    if (ref && (node?.type === "character" && metadata?.characterAssetId !== undefined && metadata.characterAssetId !== ref.assetId || node?.type === "scene" && metadata?.sceneAssetId !== undefined && metadata.sceneAssetId !== ref.assetId)) throw new Error("共享资产身份由 Backend 维护");
    if (changedRef !== undefined) {
        if (ref && !sameAssetValue(ref, changedRef)) throw new Error("共享引用身份和本地修改由 Backend 维护");
        if (!ref) {
            const source = sourceOf(rawAsset(db, String(changedRef.assetId)));
            const { edits, ...identity } = changedRef;
            if (!source || !sameAssetValue(source, identity) || source.sourceProjectId === projectId) throw new Error("共享资产引用来源不合法");
            if (edits && Object.keys(edits).length) {
                const original = db.listCanvasProjects().flatMap(p => nodes(p)).find(n => sameAssetValue(n.metadata?.sharedAssetReference, changedRef));
                if (!original) throw new Error("复制引用的编辑基线不存在，不能伪造本地修改");
            }
            const episode = db.getDramaEpisodeByCanvasId(projectId);
            if (!episode) throw new Error("共享资产只能引用到分集画布");
            if (operation.nodeType && operation.nodeType !== rawAsset(db, source.assetId)?.kind) throw new Error("引用类型与共享资产不一致");
        }
    }
    const patch = operation.patch as Record<string, unknown> | undefined;
    if (ref && patch?.type && patch.type !== node?.type) throw new Error("不能改变共享引用节点类型");
    if (node && patch?.type && patch.type !== node.type && (node.metadata?.sharedLibraryAssetId || db.listSharedAssetRecordsForProject(projectId).some(asset => sourceOf(asset)?.sourceNodeId === node.id))) throw new Error("共享资产类型不能改变，请在独立节点上创建新类型资产");
}
/** Delta receipts must contain the current projection, even when the picker snapshot was stale. */
export function normalizeAssetInsertion(db: BackendDatabase, operation: CanvasOperation) {
    if (operation.type !== "add_node") return;
    const metadata = operation.metadata as Record<string, any> | undefined;
    const ref = metadata?.sharedAssetReference as SharedAssetReference | undefined;
    if (!ref) return;
    const kind = String(operation.nodeType || rawAsset(db, ref.assetId)?.kind || "");
    const target = sharedReferenceAddress(db, kind, ref);
    const source = target ? sourceNodes(db, ref.sourceProjectId, [target])?.[0] : undefined;
    if (!source) throw new Error("共享资产源不存在或身份不一致");
    const type = kind || source.type;
    const effective = resolveSharedAssetNode({ id: String(operation.id || ""), type, title: operation.title as string, metadata }, effectiveSourceNode(source, type));
    operation.title = effective.title;
    operation.metadata = { ...effective.metadata, ...(type === "character" ? { characterAssetId: ref.assetId } : {}), ...(type === "scene" ? { sceneAssetId: ref.assetId } : {}) };
}
/** Capture ordinary update_node edits after applying the op, without storing a content replica. */
export function captureAssetEdits(db: BackendDatabase, project: CanvasProject, operation: CanvasOperation, context?: CanvasCommandContext, previousNode?: AssetNode): CanvasOperation[] {
    const textTarget = operation.target as { nodeId?: string; field?: string; segmentId?: string; textItemId?: string } | undefined;
    const isText = ["text_update", "text_replace"].includes(operation.type) && textTarget?.field === "content" && !textTarget.segmentId && !textTarget.textItemId;
    if (context?.runtimeWrite && context.source?.kind !== "task" || operation.type !== "update_node" && !isText) return [];
    const node = nodes(project).find(n => n.id === (isText ? textTarget?.nodeId : operation.id));
    const ref = node?.metadata?.sharedAssetReference as SharedAssetReference | undefined;
    if (!node || !ref) return [];
    const target = sharedReferenceAddress(db, node.type, ref);
    const rawSource = target ? sourceNodes(db, ref.sourceProjectId, [target])?.[0] : undefined;
    if (!rawSource) throw new Error("共享资产源不存在或身份不一致，保留本地编辑后重试");
    const source = effectiveSourceNode(rawSource, node.type);
    const edits = { ...ref.edits };
    const touched = new Set([...(isText ? ["metadata.content"] : []), ...(Object.keys(operation.patch || {}).includes("title") ? ["title"] : []), ...Object.keys(operation.metadata || {}).map(k => `metadata.${k}`), ...(operation.metadataDelete as string[] || []).map(k => `metadata.${k}`)]);
    if (ref.writeThrough) {
        if (context?.source?.kind === "task") {
            const taskId = String(context.source.clientId || "").replace(/^task:/, "");
            const task = taskId ? db.getTask(taskId) : null;
            const completion = context.imageCompletion;
            if (completion && completion.nodeId === node.id) {
                // Task success is published *after* the canvas commit. Only the in-process
                // dispatcher's exact, archived output can enter this path during that gap.
                const slot = node.type === "character"
                    ? node.metadata?.characterImages?.[node.metadata.characterGenerationTargetIndex]
                    : node.metadata?.[node.type + "Image"];
                if (!context.runtimeWrite || !task || task.status !== "running" || task.projectId !== project.id || task.nodeId !== node.id
                    || (task.kind !== "canvas-image" && !(task.kind === "canvas-browser-script" && task.input.mode === "image"))
                    || completion.taskId !== taskId || previousNode?.metadata?.runtimeTaskId !== taskId || node.metadata?.generationTaskId !== taskId
                    || node.metadata.inputOutdated || completion.storageKey !== slot?.storageKey
                    || (task.params.entityImageTarget && task.params.entityImageTarget !== entityImageTarget(previousNode))) {
                    throw new Error("共享实体写回与当前任务、目标或归档媒体不匹配");
                }
            } else {
                const storageKey = String(node.metadata?.storageKey || "");
                const outputs = task ? [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as Array<Record<string, unknown>> : [])] : [];
                if (!task || task.status !== "succeeded" || task.projectId !== project.id || task.nodeId !== node.id || node.metadata?.inputOutdated === true
                    || !storageKey || !outputs.some(output => String(output.storageKey || "") === storageKey)) return [];
            }
        }
        const sourceNode = source;
        const before = previousNode || node;
        const changes = sharedAssetFields(node.type).filter(field => touched.has(field) && !sameAssetValue(assetField(before, field), assetField(node, field)));
        const conflicts = changes.filter(field => !sameAssetValue(assetField(sourceNode, field), assetField(before, field)) && !sameAssetValue(assetField(sourceNode, field), assetField(node, field)));
        if (conflicts.length) throw Object.assign(collaborationError("FIELD_CONFLICT", `共享资产相同字段已变化：${conflicts.join("、")}`), { conflictTargets: conflicts });
        const patch = changedNodePatch(sourceNode, { ...sourceNode, title: changes.includes("title") ? node.title : sourceNode.title,
            metadata: { ...sourceNode.metadata, ...Object.fromEntries(changes.filter(field => field !== "title").map(field => [field.slice(9), assetField(node, field)])) } });
        if (patch) db.applyCanvasProjectOperations(ref.sourceProjectId, undefined, [patch], {
            operationId: `${context?.operationId || "shared-reference"}:write-through:${node.id}:${changes.join(",")}`,
            runtimeWrite: true, withinTransaction: true, deferredCommits: context?.deferredCommits,
            originatingProjectId: project.id,
            source: { kind: "system", clientId: "system:shared-library", label: "同步共享资产编辑" },
        });
        return [];
    }
    for (const field of sharedAssetFields(node.type).filter(f => touched.has(f))) {
        const value = assetField(node, field), shared = assetField(source, field);
        if (sameAssetValue(value, shared)) delete edits[field];
        else edits[field] = { base: edits[field] ? edits[field].base : shared, ...(value === undefined ? { deleted: true } : { value }) };
    }
    const imageField = entityImageField(node.type);
    if (imageField && (touched.has("metadata." + imageField) || node.type === "character" && touched.has("metadata.characterPrimaryIndex"))) {
        for (const key of ENTITY_IMAGE_PROJECTION_FIELDS) delete edits["metadata." + key];
    }
    const updated = { ...ref, ...(Object.keys(edits).length ? { edits } : {}) };
    if (!Object.keys(edits).length) delete updated.edits;
    node.metadata!.sharedAssetReference = updated;
    return [{ type: "update_node", id: node.id, metadata: { sharedAssetReference: updated } }];
}
function nodePatch(node: AssetNode): CanvasOperation {
    return { type: "update_node", id: node.id, patch: { title: node.title || "" }, metadata: Object.fromEntries(sharedAssetFields(node.type).filter(f => f !== "title").map(f => [f.slice(9), assetField(node, f)]).filter(([, v]) => v !== undefined)), metadataDelete: sharedAssetFields(node.type).filter(f => f !== "title" && assetField(node, f) === undefined).map(f => f.slice(9)) };
}
function changedNodePatch(previous: AssetNode, node: AssetNode): CanvasOperation | undefined {
    const changed = sharedAssetFields(node.type).filter(f => !sameAssetValue(assetField(previous, f), assetField(node, f)));
    if (!changed.length) return;
    return { type: "update_node", id: node.id, ...(changed.includes("title") ? { patch: { title: node.title || "" } } : {}),
        metadata: Object.fromEntries(changed.filter(f => f !== "title" && assetField(node, f) !== undefined).map(f => [f.slice(9), assetField(node, f)])),
        metadataDelete: changed.filter(f => f !== "title" && assetField(node, f) === undefined).map(f => f.slice(9)) };
}
function syncSharedProductionOwners(db: BackendDatabase, source: SharedAssetSource, node: AssetNode, forceRebind = false, onlyEpisode?: string | null) {
    const updates: Array<{ entityId: string; revision: number; reason?: "shared_asset_sync" }> = [];
    const clipOperations = new Map<string, CanvasOperation[]>();
    const protectedPictures = new Map<string, Set<string>>();
    const version = `shared:${crypto.createHash("sha256").update(JSON.stringify(sharedAssetFields(node.type).map(field => [field, assetField(node, field)]))).digest("hex")}`;
    const hasArchivedAt = (db.db.prepare("PRAGMA table_info(episode_productions)").all() as Array<{ name: string }>).some(column => column.name === "archived_at");
    const episodes = onlyEpisode === undefined ? db.listDramaEpisodes(source.dramaId) : onlyEpisode ? [db.getDramaEpisode(onlyEpisode)] : [];
    for (const episode of episodes) {
        if (!episode || episode.dramaId !== source.dramaId) continue;
        const row = db.db.prepare(`SELECT revision,draft_json,${hasArchivedAt ? "archived_at" : "NULL AS archived_at"} FROM episode_productions WHERE episode_id=?`).get(episode.id) as { revision: number; draft_json: unknown; archived_at: string | null } | undefined;
        if (!row || row.archived_at) continue; // Archived episodes are frozen: shared-library updates no longer flow into them.
        const draft = decodeStoredJson<EpisodeProductionData>(row.draft_json), director = draft.director;
        if (!director) continue;
        const sourceHashBefore = directorHash(director.source);
        const plans = Array.isArray(director.source?.asset_plan) ? director.source.asset_plan as Array<Record<string, any>> : [];
        const linkedPlans = plans.filter(plan => sharedProjectionMatches(db, source, plan.sharedSource, String(plan.kind || "")));
        if (!linkedPlans.length) continue;
        const linkedAssetIds = new Set(linkedPlans.map(plan => String(plan.id || plan.asset_id || "")));
        let changed = false;
        for (const plan of linkedPlans) {
            const kind = String(plan.kind || ""), entityId = String(plan.entity_id || plan.id || plan.asset_id || "");
            const metadata = node.metadata || {};
            const name = String(metadata[`${kind}Name`] || node.title || ""), description = String(metadata[`${kind}Description`] || "");
            if (kind === "character" || kind === "scene") {
                const registryName = kind === "character" ? "character_registry" : "scene_registry";
                const entity = (Array.isArray(director.source[registryName]) ? director.source[registryName] : []).find((item: Record<string, any>) => String(item.id || "") === entityId);
                if (entity) {
                    if (String(entity.name || "") !== name) { entity.name = name; changed = true; }
                    if (kind === "character" && String(entity.appearance || "") !== description) { entity.appearance = description; changed = true; }
                    if (String(entity.description || "") !== description) { entity.description = description; changed = true; }
                }
            } else if (kind === "prop") {
                if (String(plan.asset_name || "") !== name) { plan.asset_name = name; changed = true; }
                if (String(plan.description || "") !== description) { plan.description = description; changed = true; }
            }
            if (String(plan.version || "") !== version) { plan.version = version; changed = true; }
        }
        const episodeCanvasRaw = episode.canvasId ? db.getCanvasProject(episode.canvasId) : null;
        const episodeCanvas = episodeCanvasRaw ? { ...episodeCanvasRaw, nodes: nodes(episodeCanvasRaw).map(episodeNode => {
            const pointer = episodeNode.metadata?.sharedAssetReference || episodeNode.metadata?.sharedAssetOrigin;
            if (!pointer) return episodeNode;
            if (!sharedProjectionMatches(db, source, pointer, episodeNode.type)) {
                // Never let a mismatched stored ID participate in downstream tuple matching.
                const metadata = { ...episodeNode.metadata };
                delete metadata.sharedAssetReference; delete metadata.sharedAssetOrigin;
                return { ...episodeNode, metadata };
            }
            const reference = { ...(episodeNode.metadata?.sharedAssetReference || { writeThrough: true }), ...source, assetId: pointer.assetId };
            return resolveSharedAssetNode({ ...episodeNode, metadata: { ...episodeNode.metadata, sharedAssetReference: reference } }, node);
        }) } : null;
        // A pinned result is an authored choice, even after it disappears from a live source's gallery.
        // Ordinary synchronization must not switch that slot to another image. Explicit maintenance
        // may still request forceRebind. Keep unrelated/invalid plan bindings out of picture/H3 updates.
        const protectedBindings = new Set<string>();
        const subjects = (Array.isArray(director.source.subject_registry) ? director.source.subject_registry : []).map((subject: Record<string,any>) => ({
            ...subject, pictureBindings: (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []).filter((binding: Record<string,any>) => {
                const assetId = String(binding.assetId || "");
                const otherPlan = plans.some(plan => String(plan.id || plan.asset_id || "") === assetId) && !linkedAssetIds.has(assetId);
                if (otherPlan || (!forceRebind && binding.selection?.mode === "selected_result")) {
                    protectedBindings.add(String(binding.id || ""));
                    return false;
                }
                return true;
            }),
        }));
        if (episode.canvasId) protectedPictures.set(episode.canvasId,protectedBindings);
        const pictures = sharedSubjectPictureMedia(source, String(episode.canvasId || ""), subjects, episodeCanvas, forceRebind);
        const assets = director.assets && typeof director.assets === "object" ? director.assets as Record<string, Record<string, any>> : (director.assets = {} as any);
        for (const picture of pictures) {
            if (!picture.assetId) continue;
            const priorAsset = assets[picture.assetId] || {};
            const { sharedSource: _legacySharedSource, ...singleSourceAsset } = priorAsset;
            if (!picture.storageKey) {
                const nextAsset = { ...singleSourceAsset, version, nodeId: picture.nodeId, status: "planned" };
                delete nextAsset.storageKey; delete nextAsset.sha256; delete nextAsset.generationTaskId; delete nextAsset.selectedResult;
                if (JSON.stringify(priorAsset) !== JSON.stringify(nextAsset)) { assets[picture.assetId] = nextAsset; changed = true; }
                continue;
            }
            const sha256 = archivedMediaDigest(db.getMediaFile(picture.storageKey));
            if (!sha256) {
                const nextAsset = { ...singleSourceAsset, version, nodeId: picture.nodeId, storageKey: picture.storageKey, status: "planned" };
                delete nextAsset.sha256; delete nextAsset.generationTaskId; delete nextAsset.selectedResult;
                if (JSON.stringify(priorAsset) !== JSON.stringify(nextAsset)) { assets[picture.assetId] = nextAsset; changed = true; }
                continue;
            }
            const nextAsset = { ...singleSourceAsset, version, nodeId: picture.nodeId, storageKey: picture.storageKey, sha256, status: "generated",
                selectedResult: { imageId: picture.resultId, storageKey: picture.storageKey, sha256, projectId: String(episode.canvasId), nodeId: picture.nodeId } };
            delete nextAsset.generationTaskId;
            if (JSON.stringify(nextAsset.selectedResult) !== JSON.stringify(priorAsset.selectedResult)) changed = true;
            if (JSON.stringify(priorAsset) !== JSON.stringify(nextAsset)) { assets[picture.assetId] = nextAsset; changed = true; }
        }
        if (episodeCanvas) {
            const operations = sharedAssetClipInputOperations(episodeCanvas, source, pictures, protectedBindings);
            if (operations.length) clipOperations.set(String(episode.canvasId), [...(clipOperations.get(String(episode.canvasId)) || []), ...operations]);
        }
        if (directorHash(director.source) !== sourceHashBefore) changed = true;
        if (!changed) continue;
        director.sourceHash = directorHash(director.source);
        director.artifacts = director.artifacts.map((artifact: Record<string, any>) => ({ ...artifact, status: "stale" })) as typeof director.artifacts;
        director.executionAuthorized = false;
        if (director.workflow?.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
        const revision = row.revision + 1, updatedAt = new Date().toISOString();
        db.db.prepare("UPDATE episode_productions SET revision=?,draft_json=?,updated_at=? WHERE episode_id=?").run(revision, JSON.stringify(withoutDirectorProjection(draft)), updatedAt, episode.id);
        updates.push({ entityId: episode.id, revision, reason: "shared_asset_sync" });
    }
    return { updates, clipOperations, protectedPictures };
}
export function propagateAssetChanges(db: BackendDatabase, projectId: string, before: CanvasProject, after: CanvasProject, deferredCommits: CanvasCommit[], originatingProjectId?: string, forceSharedRebind = false, refreshConsumers = false) {
    const productionUpdates: Array<{ entityId: string; revision: number }> = [];
    const activeRecords = new Set(sharedProjectionRecords(db, projectId).map(asset => asset.id));
    for (const asset of db.listSharedAssetRecordsForProject(projectId)) {
        const source = sourceOf(asset);
        if (!source || source.sourceProjectId !== projectId) continue;
        const oldRaw = nodes(before).find(n => n.id === source.sourceNodeId), newRaw = nodes(after).find(n => n.id === source.sourceNodeId);
        const oldNode = oldRaw ? effectiveSourceNode(oldRaw, asset.kind) : undefined, newNode = newRaw ? effectiveSourceNode(newRaw, asset.kind) : undefined;
        if (!newNode) { if (!forceSharedRebind && oldRaw) retireMissingProjectionSource(db, source, asset.id); continue; }
        if (!activeRecords.has(asset.id)) continue;
        if (!forceSharedRebind && !refreshConsumers && oldNode && sharedAssetFields(newNode.type).every(f => sameAssetValue(assetField(oldNode, f), assetField(newNode, f)))) continue;
        // Search/directory labels are derived indexes, never a second editable content source.
        db.db.prepare("UPDATE assets SET title=?, updated_at=? WHERE id=?").run(newNode.title || "", String(after.updatedAt || new Date().toISOString()), asset.id);
        productionUpdates.push(...projectSharedSource(db, source, newNode, oldNode, deferredCommits, originatingProjectId, forceSharedRebind));
    }
    return productionUpdates;
}

/** Project a current source. A durable worker supplies exactly one live consumer per transaction. */
export function projectSharedSource(db: BackendDatabase, source: SharedAssetSource, newNode: AssetNode, oldNode: AssetNode | undefined,
    deferredCommits: CanvasCommit[], originatingProjectId?: string, forceSharedRebind = false, only?: { projectId?: string; episodeId: string | null }) {
    const projectId = source.sourceProjectId;
    const productionUpdates: NonNullable<CanvasCommit["productionUpdates"]> = [];
    const synchronized = syncSharedProductionOwners(db, source, newNode, forceSharedRebind, only?.episodeId);
    productionUpdates.push(...synchronized.updates);
    for (const id of only ? (only.projectId ? [only.projectId] : []) : new Set([...assetConsumers(db, source, true).map(consumer => consumer.projectId), ...synchronized.clipOperations.keys()])) {
        const project = db.getCanvasProject(id);
        if (!project) continue;
        if (project.id === projectId || project.id === originatingProjectId) continue;
        if (db.archivedEpisodeForCanvas(project.id)) continue; // Archived episodes keep their frozen canvas; no shared-library projection.
        const refOps: CanvasOperation[] = nodes(project).filter(n => {
            const reference = n.metadata?.sharedAssetReference;
            const origin = n.metadata?.sharedAssetOrigin;
            return sharedProjectionMatches(db,source,reference || origin,n.type);
        })
            .flatMap((n): CanvasOperation[] => {
                const reference = (n.metadata?.sharedAssetReference || { dramaId: source.dramaId, assetId: source.assetId,
                    sourceProjectId: source.sourceProjectId, sourceNodeId: source.sourceNodeId, writeThrough: true }) as SharedAssetReference;
                const linked = { ...n, metadata: { ...n.metadata, sharedAssetReference: reference } };
                const projected = resolveSharedAssetNode(linked, newNode);
                const projectedMetadata: Record<string, any> = { ...(projected.metadata || {}) };
                for (const key of ["characterAssetId", "sceneAssetId", "productionAssetId"]) {
                    if (n.metadata?.[key] !== undefined) projectedMetadata[key] = n.metadata[key];
                }
                delete projectedMetadata.sharedAssetOrigin;
                if (reference.writeThrough && reference.edits) {
                    projectedMetadata.sharedAssetReference = { ...reference, edits: undefined };
                    delete projectedMetadata.sharedAssetReference.edits;
                }
                projected.metadata = projectedMetadata;
                const patch = changedNodePatch(oldNode ? resolveSharedAssetNode(linked, oldNode) : n, projected);
                const patchMetadata = patch?.metadata && typeof patch.metadata === "object" ? patch.metadata as Record<string, unknown> : {};
                const patchDelete = Array.isArray(patch?.metadataDelete) ? patch.metadataDelete.map(String) : [];
                const patchFields = patch?.patch && typeof patch.patch === "object" ? patch.patch as Record<string, unknown> : undefined;
                const metadata: Record<string, unknown> = { ...patchMetadata, sharedAssetReference: projectedMetadata.sharedAssetReference };
                const metadataDelete = [...patchDelete, ...(n.metadata?.sharedAssetOrigin ? ["sharedAssetOrigin"] : [])];
                if (!patch && !n.metadata?.sharedAssetOrigin && JSON.stringify(reference) === JSON.stringify(projectedMetadata.sharedAssetReference)) return [];
                return [{ type: "update_node", id: String(n.id), ...(patchFields ? { patch: patchFields } : {}), metadata,
                    ...(metadataDelete.length ? { metadataDelete } : {}) } as CanvasOperation];
            });
        const ops = [...refOps, ...(synchronized.clipOperations.get(project.id) || [])];
        if (ops.length) db.applyCanvasProjectOperations(project.id, undefined, ops, { runtimeWrite: true, withinTransaction: true, deferredCommits,
            protectedPictureBindingIds: [...(synchronized.protectedPictures.get(project.id) || [])],
            ...(oldNode ? { referenceSourceBefore: { sourceProjectId: projectId, sourceNodeId: source.sourceNodeId, node: oldNode } } : {}),
            source: { kind: "system", clientId: "system:shared-library", label: "同步共享资产" } });
    }
    return productionUpdates;
}

/** Run in the authoritative source edit transaction, including for non-entity media. */
export function retireMissingProjectionSource(db: BackendDatabase, source: SharedAssetSource, assetId: string) {
    if (!db.db.isTransaction) throw new Error("共享源删除需随画布事务提交");
    assertUnused(db, source);
    db.deleteAssetRecord(assetId);
    db.db.prepare("UPDATE shared_asset_identities SET state='retired', identity_revision=identity_revision+1 WHERE source_project_id=? AND source_node_id=? AND state='active'")
        .run(source.sourceProjectId, source.sourceNodeId);
    db.db.prepare("DELETE FROM shared_asset_projection_outbox WHERE project_id=? AND node_id=?").run(source.sourceProjectId, source.sourceNodeId);
    db.db.prepare("DELETE FROM shared_asset_projection_cursors WHERE project_id=? AND node_id=?").run(source.sourceProjectId, source.sourceNodeId);
}

/** One-time, idempotent rebind of current episode workspaces to exact shared source identities. */
export function reconcileSharedAssetConsumers(db: BackendDatabase, projectId: string, forceSharedRebind = true) {
    const current = db.getCanvasProject(projectId);
    if (!current) throw new Error(`共享资产画布不存在: ${projectId}`);
    const commits: CanvasCommit[] = [];
    db.db.exec("BEGIN IMMEDIATE");
    try {
        const updates = propagateAssetChanges(db, projectId, { ...current, nodes: [] }, current, commits, undefined, forceSharedRebind, true);
        db.db.exec("COMMIT");
        for (const commit of commits) db.notifyCanvasCommit(commit);
        return { projectId, productionUpdates: updates, synchronizedCanvasRevisions: commits.map(commit => ({ projectId: commit.projectId, revision: commit.revision })) };
    } catch (error) {
        db.db.exec("ROLLBACK");
        throw error;
    }
}
type AssetReceiptRow = { request_hash: string; receipt_json: string };
export function libraryWriteReceipt(db: BackendDatabase, operationId: string) {
    const row = db.db.prepare("SELECT request_hash, receipt_json FROM shared_library_receipts WHERE operation_id=?").get(operationId) as AssetReceiptRow | undefined;
    if (!row) return undefined;
    const receipt = JSON.parse(row.receipt_json) as { assetId?: string; source?: SharedAssetSource; adoption?: unknown };
    // This table also contains the independent historical image-adoption receipts.
    if (!receipt.assetId || receipt.adoption) return { requestHash: row.request_hash, otherCommand: true as const };
    return { requestHash: row.request_hash, assetId: receipt.assetId, source: receipt.source };
}

/** Return current projection only after proving the exact original write.
 * A deleted historical result remains a committed receipt and must not be recreated. */
export function replayLibraryWrite(db: BackendDatabase, operationId: string, fingerprint: string): Asset | undefined {
    const receipt = libraryWriteReceipt(db, operationId);
    if (!receipt) return undefined;
    if (receipt.requestHash !== fingerprint || receipt.otherCommand) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于不同资产请求");
    const asset = db.getAsset(receipt.assetId!);
    if (!asset) throw Object.assign(collaborationError("ASSET_RECEIPT_TARGET_MISSING", "原素材写入已提交，但当前素材已删除；不会复建"), { operationId, committed: true, assetId: receipt.assetId });
    return asset;
}

export function writeDramaAsset(db: BackendDatabase, asset: Asset, command: AssetWriteCommand = {}): Asset {
    // The HTTP preflight cannot serialize two backends sharing a SQLite file.
    // Hold the write lock across replay, existence/candidate checks, identity
    // registration, node materialization and receipt. Do not impose the automatic
    // no-guess policy on manually created independent same-name assets.
    if (command.createOnly && !command.withinTransaction) {
        const commits: CanvasCommit[] = [];
        db.db.exec("BEGIN IMMEDIATE");
        let saved: Asset;
        try {
            saved = writeDramaAsset(db, asset, { ...command, withinTransaction: true, deferredCommits: commits });
            db.db.exec("COMMIT");
        } catch (error) {
            db.db.exec("ROLLBACK");
            throw error;
        }
        for (const commit of commits) db.notifyCanvasCommit(commit);
        return saved;
    }
    const requestedAsset = asset;
    const operationId = command.operationId || crypto.randomUUID();
    const fingerprint = commandFingerprint(command.request || { asset: requestedAsset, canvasSource: command.canvasSource, discardLocal: command.discardLocal, resolveConflicts: command.resolveConflicts, assetBase: command.assetBase, createOnly: command.createOnly, creationIntent: command.creationIntent });
    // Before inspecting the current owner or source, resolve the immutable
    // command receipt. In particular a replay must never relocate a source.
    if (command.operationId) {
        const replay = replayLibraryWrite(db, operationId, fingerprint);
        if (replay) { command.onReplay?.(); return replay; }
    }
    const existing = rawAsset(db, asset.id);
    if (command.creationIntent === "automatic-shared-registration" && !command.createOnly)
        throw collaborationError("SHARED_SOURCE_CONFLICT", "自动共享登记必须使用仅创建模式");
    if (command.createOnly) {
        if (existing) throw collaborationError("FIELD_CONFLICT", "素材已存在，请刷新后编辑");
        // Older pipeline callers only provided source + createOnly. Manual
        // imports now explicitly opt out while retaining their provenance.
        const automatic = command.creationIntent === "automatic-shared-registration"
            || (command.creationIntent === undefined && asset.source === "pipeline" && isSharedKind(asset.kind));
        if (automatic) {
            if (!isSharedKind(asset.kind) || !asset.dramaId || !db.isDramaProject(asset.dramaId) || command.canvasSource || command.discardLocal)
                throw collaborationError("SHARED_SOURCE_CONFLICT", "自动共享登记必须创建剧目内的新源");
            const shared = ensureProductionCanvas(db, "shared-assets", asset.dramaId, undefined, true).project.id;
            const alias = db.db.prepare("SELECT canonical_asset_id FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type='asset' AND alias_project_id='' AND alias_id=?")
                .get(asset.dramaId, asset.kind, asset.id);
            const candidates = searchSharedIdentityCandidates(db, { consumerOwner: { kind: "canvas", id: shared }, kind: asset.kind });
            if (alias || candidates.some(c => c.assetId === asset.id))
                throw collaborationError("SHARED_SOURCE_CONFLICT", `SHARED_SOURCE_CONFLICT: ${asset.id} 已有共享身份，请明确核对来源`);
            const norm = (name: unknown) => typeof name === "string" ? name.normalize("NFKC").trim().toLocaleLowerCase() : "";
            const aliases = Array.isArray(asset.data?.aliases) ? asset.data.aliases : [];
            const wanted = new Set([asset.title, asset.data?.name, ...aliases].map(norm).filter(Boolean));
            if (!wanted.size) throw collaborationError("SHARED_SOURCE_CONFLICT", "自动共享登记缺少名称");
            if (candidates.some(c => [c.name, ...c.aliases].some(n => wanted.has(norm(n)))))
                throw collaborationError("SHARED_SOURCE_AMBIGUOUS", `SHARED_SOURCE_AMBIGUOUS: ${asset.kind}:${asset.title} 已有同名或别名来源，请明确选择`);
        }
    }
    let source = sourceOf(existing);
    if (source && sharedNodeAlias(db, source.sourceProjectId, source.sourceNodeId).length)
        throw collaborationError("SHARED_SOURCE_CONFLICT", "历史共享节点已建立来源映射，请在权威素材编辑");
    // A canvas publishes content only; concurrent directory edits belong to the library UI.
    if (existing && command.canvasSource) asset = { ...asset, tags: existing.tags, folderId: existing.folderId, note: existing.note, source: existing.source,
        metadata: { ...asset.metadata, ...existing.metadata, lastUpdatedFrom: command.canvasSource } };
    if (source && asset.dramaId === undefined) asset = { ...asset, dramaId: existing!.dramaId };
    if (!source && asset.metadata?.sharedAssetSource) throw new Error("共享资产来源由 Backend 维护，不能伪造");
    if (!source && (!asset.dramaId || !db.isDramaProject(asset.dramaId) || !kinds.has(asset.kind))) {
        // Legacy bulk synchronization has no explicit operation identity.
        if (!command.operationId) return db.upsertAssetRecord(asset);
        db.db.exec(command.withinTransaction ? "SAVEPOINT library_record_write" : "BEGIN IMMEDIATE");
        try {
            const saved = db.upsertAssetRecord(asset);
            db.db.prepare("INSERT INTO shared_library_receipts(operation_id, request_hash, receipt_json) VALUES(?,?,?)")
                .run(operationId, fingerprint, JSON.stringify({ assetId: saved.id }));
            db.db.exec(command.withinTransaction ? "RELEASE library_record_write" : "COMMIT");
            return saved;
        } catch (error) { db.db.exec(command.withinTransaction ? "ROLLBACK TO library_record_write; RELEASE library_record_write" : "ROLLBACK"); throw error; }
    }
    if (source && asset.dramaId !== source.dramaId) {
        assertUnused(db, source);
        const commits: CanvasCommit[] = [];
        db.db.exec(command.withinTransaction ? "SAVEPOINT relocate_library_asset" : "BEGIN IMMEDIATE");
        try {
            db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "delete_node", id: source.sourceNodeId }], { runtimeWrite: true, withinTransaction: true, deferredCommits: commits });
            const metadata = { ...asset.metadata }; delete metadata.sharedAssetSource;
            const saved = writeDramaAsset(db, { ...asset, metadata }, { ...command, operationId, request: command.request || { asset: requestedAsset, canvasSource: command.canvasSource, discardLocal: command.discardLocal, resolveConflicts: command.resolveConflicts, assetBase: command.assetBase }, withinTransaction: true, deferredCommits: commits });
            db.db.exec(command.withinTransaction ? "RELEASE relocate_library_asset" : "COMMIT");
            if (command.withinTransaction) command.deferredCommits?.push(...commits); else for (const commit of commits) db.notifyCanvasCommit(commit);
            return saved;
        } catch (error) { db.db.exec(command.withinTransaction ? "ROLLBACK TO relocate_library_asset; RELEASE relocate_library_asset" : "ROLLBACK"); throw error; }
    }
    if (source && existing?.kind !== asset.kind) throw new Error("共享资产类型不能改变");
    const commits: CanvasCommit[] = [];
    db.db.exec(command.withinTransaction ? "SAVEPOINT shared_library_write" : "BEGIN IMMEDIATE");
    try {
        if (!source) {
            const shared = ensureProductionCanvas(db, "shared-assets", asset.dramaId!, undefined, true);
            source = { dramaId: asset.dramaId!, assetId: asset.id, sourceProjectId: shared.project.id, sourceNodeId: `library-${asset.id}` };
        }
        let local: AssetNode | undefined;
        if (command.canvasSource) {
            const p = db.getCanvasProject(command.canvasSource.projectId);
            local = nodes(p).find(n => n.id === command.canvasSource!.nodeId);
            if (!local) throw new Error("来源节点不存在");
            const episode = db.getDramaEpisodeByCanvasId(command.canvasSource.projectId);
            if (command.canvasSource.projectId !== source.sourceProjectId && episode?.dramaId !== source.dramaId) throw new Error("来源节点不属于目标剧目");
            if (local.metadata?.sharedAssetOrigin) throw new Error("共享引用请在本集主体图片选择器中切换来源节点");
            if (local.metadata?.productionScriptId) throw new Error("正式剧本节点请沿剧本编辑入口保存；可将独立文本素材加入资产库");
            if (local.metadata?.sharedAssetReference?.assetId && local.metadata.sharedAssetReference.assetId !== asset.id) throw new Error("引用不能更新其他共享资产");
        }
        const sharedProject = db.getCanvasProject(source.sourceProjectId)!;
        // Saving an existing shared-canvas card under a new client asset ID attaches a
        // proven alias to that physical card; never create a second content node or directory row.
        if (!existing && local && local.type===asset.kind && isSharedKind(asset.kind) && command.canvasSource?.projectId===source.sourceProjectId) {
            const bound=identityAt(db,source.sourceProjectId,local.id);
            if (bound && bound.state==="active" && bound.kind===asset.kind && bound.source_drama_id===source.dramaId && bound.canonical_asset_id!==asset.id) {
                const registered=rawAsset(db,bound.canonical_asset_id);
                if (!registered) throw new Error("原共享素材目录记录缺失；未修改节点");
                const alias=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type='asset' AND alias_project_id='' AND alias_id=?").get(source.dramaId,asset.kind,asset.id);
                if(alias && alias.canonical_asset_id!==registered.id) throw new Error("该旧资产 ID 已绑定其他共享来源");
                if(!alias)db.db.prepare("INSERT INTO shared_asset_aliases(source_drama_id,kind,alias_type,alias_project_id,alias_id,canonical_asset_id,evidence) VALUES(?,?,'asset','',?,?,?)").run(source.dramaId,asset.kind,asset.id,registered.id,"explicit-save-existing-node");
                source={...source,assetId:registered.id,sourceNodeId:local.id};
                asset={...asset,id:registered.id,metadata:{...registered.metadata,...asset.metadata}};
            }
        }
        let canonical = nodes(sharedProject).find(n => n.id === source!.sourceNodeId);
        // Reserve the authoritative ID inside this same transaction, before nested canvas ops.
        // A collision at a deterministic address must never overwrite an unrelated existing card.
        if (!existing && canonical && (!local || local.id !== canonical.id || command.canvasSource?.projectId !== source.sourceProjectId)) throw new Error("预留共享节点地址已被占用，未覆盖现有节点");
        if (!canonical && local && command.canvasSource?.projectId === source.sourceProjectId && local.type === asset.kind) source.sourceNodeId = local.id;
        if (!command.discardLocal && isSharedKind(asset.kind)) registerSharedIdentity(db,asset.kind,source,"library-write");
        const canonicalContent = canonical ? effectiveSourceNode(canonical, asset.kind) : undefined;
        if (command.discardLocal && !local?.metadata?.sharedAssetReference) throw new Error("该节点没有共享引用");
        if (!command.discardLocal) {
            const next = nodeForAsset(asset);
            if (canonicalContent && command.assetBase && !local?.metadata?.sharedAssetReference) {
                const base = nodeForAsset({ ...asset, ...command.assetBase });
                const changed = sharedAssetFields(next.type).filter(f => !sameAssetValue(assetField(base, f), assetField(next, f)));
                const conflicts = changed.filter(f => !sameAssetValue(assetField(canonicalContent, f), assetField(base, f)) && !sameAssetValue(assetField(canonicalContent, f), assetField(next, f)));
                if (conflicts.length && command.resolveConflicts !== "local") throw Object.assign(collaborationError("FIELD_CONFLICT", `共享资产相同字段已变化：${conflicts.join("、")}`), { conflictTargets: conflicts });
                const edits = new Map(changed.map(f => [f, assetField(next, f)]));
                Object.assign(next, structuredClone(canonicalContent));
                for (const [f, v] of edits) setAssetField(next, f, v);
            }
            if (local?.metadata?.sharedAssetReference) {
                if (!canonical) throw new Error("共享资产源不存在");
                Object.assign(next, structuredClone(canonicalContent));
                const edits = { ...(local.metadata.sharedAssetReference as SharedAssetReference).edits };
                const requested = nodeForAsset(asset);
                const selectedKey = requested.metadata?.storageKey;
                const history = [...(local.metadata.generatedImageHistory || []), ...(local.metadata.images || []), ...(local.metadata.loopOutputHistory || [])];
                if (["image", "video", "audio"].includes(asset.kind) && selectedKey && selectedKey !== local.metadata.storageKey && history.some(result => result.storageKey === selectedKey)) {
                    for (const f of sharedAssetFields(asset.kind).filter(f => f.startsWith("metadata."))) {
                        const value = assetField(requested, f);
                        if (!sameAssetValue(value, assetField(canonicalContent!, f))) edits[f] = { base: edits[f]?.base ?? assetField(canonicalContent!, f), ...(value === undefined ? { deleted: true } : { value }) };
                    }
                }
                const mediaContentByKey = ["image", "video", "audio"].includes(asset.kind) && Boolean(selectedKey);
                if ((command.request as Record<string, unknown> | undefined)?.data && Object.keys(edits).some(f => !(f === "metadata.content" && mediaContentByKey) && !sameAssetValue(edits[f].deleted ? undefined : edits[f].value, assetField(requested, f)))) throw collaborationError("LOCAL_INPUT_CHANGED", "本地内容在保存过程中已变化，修改已保留，请再次更新资产库");
                const conflicts = Object.entries(edits).filter(([f, e]) => !sameAssetValue(assetField(canonicalContent!, f), e.base) && !sameAssetValue(assetField(canonicalContent!, f), e.deleted ? undefined : e.value)).map(([f]) => f);
                if (conflicts.length && command.resolveConflicts !== "local") throw Object.assign(collaborationError("FIELD_CONFLICT", `共享资产相同字段已变化：${conflicts.join("、")}`), { conflictTargets: conflicts });
                for (const [f, e] of Object.entries(edits)) setAssetField(next, f, e.deleted ? undefined : e.value);
            }
            if (canonical && canonicalContent) {
                if (canonical.type === "config" && sharedAssetFields(asset.kind).filter(f => f !== "title").some(f => !sameAssetValue(assetField(canonicalContent, f), assetField(next, f)))) throw new Error("正式共享生成资产请在源画布选择或生成媒体；本地修改已保留");
                const patch = changedNodePatch(canonicalContent, { ...next, id: canonical.id });
                if (patch) db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [patch], { runtimeWrite: true, withinTransaction: true, deferredCommits: commits });
            } else {
                const position = productionNodePosition(nodes(sharedProject), { x: 0, y: 0 }, 340, 360);
                const reusable = local && local.type === asset.kind && command.canvasSource?.projectId === source.sourceProjectId;
                if (reusable && local) { source.sourceNodeId = local.id; db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "update_node", id: local.id, metadata: { sharedLibraryAssetId: asset.id } }], { runtimeWrite: true, withinTransaction: true, deferredCommits: commits }); }
                else db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "add_node", id: source.sourceNodeId, nodeType: next.type, title: next.title, position, width: 340, height: 360, metadata: { ...next.metadata, sharedLibraryAssetId: asset.id, status: "success" } }], { runtimeWrite: true, withinTransaction: true, deferredCommits: commits });
            }
            db.upsertAssetRecord({ ...asset, updatedAt: new Date().toISOString(), data: {}, coverUrl: "", metadata: { ...asset.metadata, sharedAssetSource: source } });
        }
        if (local && command.canvasSource && local.type === asset.kind && command.canvasSource.projectId !== source.sourceProjectId) {
            const sourceNode = effectiveSourceNode(nodes(rawProject(db, source.sourceProjectId)).find(n => n.id === source!.sourceNodeId)!, asset.kind);
            const reference: SharedAssetReference = { ...source };
            // 首次存入资产库时，本地内容已写进 canonical 共享节点；不再把整份共享字段留存为分集 edits。
            // 否则 resolveSharedAssetNode 会优先用 edits 里的旧快照，共享节点后续改图/改造型永远传不到分集。
            // 分集自己的独立造型走 characterLookOf 形态卡，不靠 edits 覆盖共享内容。
            const resolved = resolveSharedAssetNode({ ...local, metadata: { ...local.metadata, sharedAssetReference: reference } }, sourceNode);
            const patch = nodePatch(resolved);
            patch.metadata = { ...patch.metadata as Record<string, unknown>, sharedAssetReference: reference, ...(asset.kind === "character" ? { characterAssetId: asset.id } : {}) };
            db.applyCanvasProjectOperations(command.canvasSource.projectId, undefined, [patch], { runtimeWrite: true, withinTransaction: true, deferredCommits: commits });
        }
        db.db.prepare("INSERT INTO shared_library_receipts(operation_id, request_hash, receipt_json) VALUES(?,?,?)").run(operationId, fingerprint, JSON.stringify({ assetId: asset.id, source }));
        db.db.exec(command.withinTransaction ? "RELEASE shared_library_write" : "COMMIT");
    } catch (error) { db.db.exec(command.withinTransaction ? "ROLLBACK TO shared_library_write; RELEASE shared_library_write" : "ROLLBACK"); throw error; }
    if (command.withinTransaction) command.deferredCommits?.push(...commits); else for (const commit of commits) db.notifyCanvasCommit(commit);
    return db.getAsset(asset.id)!;
}
export function deleteDramaAsset(db: BackendDatabase, id: string): number {
    const source = sourceOf(rawAsset(db, id));
    if (!source) return db.deleteAssetRecord(id);
    if (sharedNodeAlias(db, source.sourceProjectId, source.sourceNodeId).length)
        throw collaborationError("ASSET_IN_USE", "历史共享节点和目录保留用于追溯，不能从素材库删除");
    const siblings=db.listSharedAssetRecordsForProject(source.sourceProjectId).filter(a=>a.id!==id && sourceOf(a)?.sourceNodeId===source.sourceNodeId);
    if (siblings.length) {
        const canonical=identityAt(db,source.sourceProjectId,source.sourceNodeId);
        const alias=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type='asset' AND alias_project_id='' AND alias_id=?").get(source.dramaId,rawAsset(db,id)!.kind,id);
        if (canonical && alias?.canonical_asset_id===canonical.canonical_asset_id && !hasCurrentAssetIdReference(db,id)) return db.deleteAssetRecord(id);
        throw collaborationError("ASSET_IN_USE","同一来源仍有其他目录记录；明确核对归属前保留原节点");
    }
    const binding = nodes(rawProject(db, source.sourceProjectId)).find(n => n.id === source.sourceNodeId)?.metadata?.productionEntity as Record<string, unknown> | undefined;
    assertUnused(db, source, binding?.ownerKind === "canvas" && binding.ownerId === source.sourceProjectId);
    const commits: CanvasCommit[] = [];
    db.db.exec("BEGIN IMMEDIATE");
    try {
        db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "delete_node", id: source.sourceNodeId }], { withinTransaction: true, deferredCommits: commits });
        db.deleteAssetRecord(id);
        db.db.exec("COMMIT");
    } catch (error) { db.db.exec("ROLLBACK"); throw error; }
    for (const commit of commits) db.notifyCanvasCommit(commit);
    return 1;
}
