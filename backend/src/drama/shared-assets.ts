import crypto from "node:crypto";
import fs from "node:fs";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { BackendDatabase } from "../db.js";
import { productionCanvasContext } from "./production-canvas.js";
import { resolveExactSharedIdentity, identityAt, sharedNodeAlias, isSharedKind, registerSharedIdentity } from "./shared-identity.js";

export type ApprovedSharedAsset = { id: string; dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string; sourceVersion: number;
    storageKey: string; sha256: string; evidence: string; reviewStatus: "unreviewed" | "approved"; snapshot: Record<string, any>; createdAt: string };
const stable = (...parts: string[]) => crypto.createHash("sha256").update(parts.join("\0")).digest("hex");
const record = (value: unknown): Record<string, any> => value && typeof value === "object" ? value as Record<string, any> : {};
function fromRow(row: Record<string, any>): ApprovedSharedAsset {
    return { id: row.id, dramaId: row.drama_id, assetId: row.asset_id, sourceProjectId: row.source_project_id, sourceNodeId: row.source_node_id,
        sourceVersion: row.source_version, storageKey: row.storage_key, sha256: row.sha256, evidence: row.evidence || "", reviewStatus: row.evidence ? "approved" : "unreviewed", snapshot: JSON.parse(row.snapshot_json), createdAt: row.created_at };
}
export function listApprovedSharedAssets(db: BackendDatabase, dramaId: string) {
    return (db.db.prepare(`SELECT a.* FROM drama_asset_versions a WHERE drama_id=? AND rowid=(
        SELECT MAX(b.rowid) FROM drama_asset_versions b WHERE b.drama_id=a.drama_id AND b.asset_id=a.asset_id) ORDER BY a.asset_id`).all(dramaId) as Record<string, any>[]).map(fromRow);
}
export function sharedAssetHistory(db: BackendDatabase, dramaId: string) {
    return (db.db.prepare("SELECT * FROM drama_asset_versions WHERE drama_id=? ORDER BY rowid DESC").all(dramaId) as Record<string, any>[]).map(fromRow);
}

/** 单个资产的版本历史（只读真值，按 asset_id 过滤，供设定详情版本记录展示）。 */
export function sharedAssetVersionsForAsset(db: BackendDatabase, dramaId: string, assetId: string) {
    // Historical rows may carry the director asset ID, distinct from the library's ID.
    // Relate them by an exact verified address on read, retaining the original version evidence.
    const project=db.db.prepare("SELECT shared_asset_canvas_id AS id FROM drama_projects WHERE folder_id=?").get(dramaId);
    const kind=db.getAssetRecord(assetId)?.kind;
    if (!project?.id) return [];
    const kinds=isSharedKind(String(kind||""))?[String(kind) as "character"|"scene"|"prop"]:["character","scene","prop"] as const;
    const resolved=kinds.map(k=>resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:String(project.id)},kind:k,dramaId,assetId}))
        .filter(r=>r.status==="resolved");
    if (resolved.length===1) {
        const c=resolved[0].canonical;
        const nodeIds=[c.sourceNodeId,...db.db.prepare("SELECT alias_id FROM shared_asset_aliases WHERE source_drama_id=? AND alias_type='node' AND alias_project_id=? AND canonical_asset_id=?").all(dramaId,c.sourceProjectId,c.assetId).map(r=>String(r.alias_id))];
        return (db.db.prepare(`SELECT * FROM drama_asset_versions WHERE drama_id=? AND
            (asset_id=? OR (source_project_id=? AND source_node_id IN (SELECT value FROM json_each(?)))) ORDER BY rowid DESC`)
            .all(dramaId,assetId,c.sourceProjectId,JSON.stringify(nodeIds)) as Record<string,any>[]).map(fromRow);
    }
    return (db.db.prepare("SELECT * FROM drama_asset_versions WHERE drama_id=? AND asset_id=? ORDER BY rowid DESC").all(dramaId, assetId) as Record<string, any>[]).map(fromRow);
}

/** Register a usable media version; review evidence is optional historical metadata. */
export function registerSharedAssetVersion(db: BackendDatabase, projectId: string, version: number, assetId: string, director: DirectorProduction) {
    const outer=db.db.isTransaction;
    db.db.exec(outer?"SAVEPOINT shared_media_registration":"BEGIN IMMEDIATE");
    try {
        registerMediaInTransaction(db,projectId,version,assetId,director);
        db.db.exec(outer?"RELEASE shared_media_registration":"COMMIT");
    } catch(error) {db.db.exec(outer?"ROLLBACK TO shared_media_registration; RELEASE shared_media_registration":"ROLLBACK"); throw error;}
}
function registerMediaInTransaction(db:BackendDatabase,projectId:string,version:number,assetId:string,director:DirectorProduction) {
    const drama = db.db.prepare("SELECT folder_id FROM drama_projects WHERE shared_asset_canvas_id=?").get(projectId) as { folder_id: string } | undefined;
    const asset = director.assets[assetId];
    const reviewed = asset?.status === "approved" && Boolean(asset.evidence?.trim());
    if (!drama || !asset || !["approved", "generated", "planned"].includes(asset.status) || !asset.nodeId || !asset.storageKey || !asset.sha256) return;
    const node = (db.getCanvasProject(projectId)?.nodes as Record<string, any>[] || []).find(item => item.id === asset.nodeId);
    if (!node) throw new Error(`共享素材「${assetId}」的引用节点 ${asset.nodeId} 已不在画布上，请重新绑定素材`);
    const now = new Date().toISOString();
    const media = db.getMediaFile(asset.storageKey);
    if (!media || !fs.existsSync(media.filePath) || crypto.createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex") !== asset.sha256) throw new Error(`共享素材「${assetId}」的归档文件或摘要无效`);
    const id = `${reviewed ? "approved" : "version"}-${stable(projectId, String(version), assetId, asset.storageKey, asset.sha256)}`;
    const roleNode = ["character", "scene", "prop"].includes(node.type);
    const character = node.type === "character";
    const snapshot = { title: node.title || assetId, type: roleNode ? node.type : "image", width: node.width || 340, height: node.height || 260,
        version: asset.version, content: asset.storageKey, metadata: { storageKey: asset.storageKey, naturalWidth: media.width, naturalHeight: media.height, mimeType: media.mimeType,
            ...(node.metadata?.sharedPromotionOrigin ? { sharedPromotionOrigin: structuredClone(node.metadata.sharedPromotionOrigin) } : {}),
            ...(character ? { characterName: node.metadata?.characterName || node.title, characterDescription: node.metadata?.characterDescription || "", characterEnglishName: node.metadata?.characterEnglishName || "",
                characterAliases: Array.isArray(node.metadata?.characterAliases) ? node.metadata.characterAliases : [],
                characterImages: (Array.isArray(node.metadata?.characterImages) ? node.metadata.characterImages : []).filter((image: any) => image.storageKey === asset.storageKey), characterPrimaryIndex: 0 } : {}),
            ...(node.type === "scene" ? { sceneName: node.metadata?.sceneName || node.title, sceneDescription: node.metadata?.sceneDescription || "", sceneImage: structuredClone(node.metadata?.sceneImage || {}) } : {}),
            ...(node.type === "prop" ? { propName: node.metadata?.propName || node.title, propDescription: node.metadata?.propDescription || "", propImage: structuredClone(node.metadata?.propImage || {}) } : {}) } };
    db.db.prepare(`INSERT OR IGNORE INTO drama_asset_versions
        (id, drama_id, asset_id, source_project_id, source_node_id, source_version, storage_key, sha256, snapshot_json, evidence, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, drama.folder_id, assetId, projectId, asset.nodeId, version, asset.storageKey, asset.sha256, JSON.stringify(snapshot), reviewed ? asset.evidence || "" : "", now);
    // The reviewed node already is the canonical shared instance. This caller owns the
    // production transaction; bind the directory directly, without creating a second node.
    const here = db.listSharedAssetRecordsForProject(projectId).filter(item => (item.metadata.sharedAssetSource as { sourceNodeId: string }).sourceNodeId === asset.nodeId);
    const identity = identityAt(db,projectId,asset.nodeId);
    const preferred = here.find(a=>a.id===node.metadata?.sharedLibraryAssetId);
    if ((identity && identity.state!=="active") || (!identity && here.length>1 && !preferred)) throw new Error("共享素材版本没有唯一权威来源；未登记");
    const existingLibrary = identity ? here.find(a=>a.id===identity.canonical_asset_id) : preferred || here[0];
    const libraryId = identity?.canonical_asset_id || existingLibrary?.id || `shared-${stable(drama.folder_id, assetId)}`;
    const formalPlan=(Array.isArray(director.source.asset_plan)?director.source.asset_plan:[] as any[]).find((p:any)=>String(p.id||p.asset_id)===assetId) as any;
    const sourceKind=isSharedKind(node.type)?node.type:(node.type==="config" && node.metadata?.productionAssetId===assetId ? String(formalPlan?.kind||"") : "");
    if(isSharedKind(sourceKind)) registerSharedIdentity(db,sourceKind,{dramaId:drama.folder_id,assetId:libraryId,sourceProjectId:projectId,sourceNodeId:asset.nodeId},"verified-media-version");
    db.upsertAssetRecord({ id: libraryId, kind: roleNode ? node.type : "image", title: String(snapshot.title), coverUrl: "", tags: existingLibrary?.tags || ["shared"],
        folderId: existingLibrary?.folderId || null, dramaId: drama.folder_id, source: existingLibrary?.source || "production-shared", note: existingLibrary?.note || null,
        data: {},
        metadata: { ...existingLibrary?.metadata, versionId: id, reviewStatus: reviewed ? "approved" : "unreviewed", assetId, sourceProjectId: projectId, sourceNodeId: asset.nodeId,
            sharedAssetSource: { dramaId: drama.folder_id, assetId: libraryId, sourceProjectId: projectId, sourceNodeId: asset.nodeId } }, createdAt: existingLibrary?.createdAt || now, updatedAt: now });
}

/**
 * 兼容包装：共享素材登记不再等待显式审核结论。
 * 只要本轮发布稿里该资产已经有归档媒体，就登记为可用版本；审核记录退化为可选的历史信息。
 * 这样分集引用共享图不需要「先审批」这一步。
 */
export function registerApprovedSharedAsset(db: BackendDatabase, projectId: string, version: number, assetId: string, director: DirectorProduction) {
    const asset = director.assets[assetId];
    if (!asset?.storageKey) return;
    return registerSharedAssetVersion(db, projectId, version, assetId, director);
}

export type SharedAssetIdentity = { dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string };

/** A local or canonical source node must carry an explicit link to the same shared source. */
export function sharedAssetNodeMatchesSource(node: Record<string, any> | null | undefined, source: SharedAssetIdentity) {
    if (!node) return false;
    const metadata = record(node.metadata);
    const references = [metadata.sharedAssetReference, metadata.sharedAssetOrigin]
        .filter((value): value is Record<string, any> => Boolean(value && typeof value === "object" && !Array.isArray(value)));
    return references.length > 0 && references.every(reference =>
        reference.dramaId === source.dramaId
        && reference.assetId === source.assetId
        && reference.sourceProjectId === source.sourceProjectId
        && reference.sourceNodeId === source.sourceNodeId);
}

/** A historical directory ID or node may differ from the formal plan, but
 * every pointer must resolve to the same exact canonical identity. Preserve
 * strict legacy equality without inventing identity from names or media. */
export function sharedAssetNodeMatchesVerifiedSource(db: BackendDatabase, projectId: string,
    kind: string, node: Record<string, any> | null | undefined, source: SharedAssetIdentity) {
    if (sharedAssetNodeMatchesSource(node, source)) return true;
    if (!node || !isSharedKind(kind)) return false;
    const metadata = record(node.metadata);
    const refs = [metadata.sharedAssetReference, metadata.sharedAssetOrigin]
        .filter(value => value !== undefined && value !== null);
    if (!refs.length) return false;
    const resolve = (value: Record<string, any>) => {
        if (!["dramaId", "assetId", "sourceProjectId", "sourceNodeId"].every(key => typeof value[key] === "string" && value[key])) return undefined;
        const result = resolveExactSharedIdentity(db, { consumerOwner: { kind: "canvas", id: projectId }, kind,
            dramaId: value.dramaId, assetId: value.assetId, sourceProjectId: value.sourceProjectId, sourceNodeId: value.sourceNodeId });
        return result.status === "resolved" ? result.canonical : undefined;
    };
    const expected = resolve(source);
    return Boolean(expected && refs.every(value => {
        const actual = resolve(record(value));
        return actual && actual.dramaId === expected.dramaId && actual.assetId === expected.assetId
            && actual.sourceProjectId === expected.sourceProjectId && actual.sourceNodeId === expected.sourceNodeId;
    }));
}

export type SharedIdentityResolution = { productionAssetId: string; canonicalName: string; aliases: string[] };
export type SharedIdentitySource = { dramaId?: string; assetId?: string; sourceProjectId?: string; sourceNodeId?: string };
export type SharedIdentityResolver = (kind: "character" | "scene" | "prop", name: string, aliases: string[], source?: SharedIdentitySource) => SharedIdentityResolution | undefined;

const sharedPaid = (metadata: Record<string, any>, kind: "character" | "scene" | "prop") => String(
    metadata.productionAssetId
    || (kind === "character" ? metadata.characterAssetId : kind === "scene" ? (metadata.sceneAssetId || metadata.assetId) : metadata.assetId)
    || "");
const sharedAliases = (metadata: Record<string, any>, kind: "character" | "scene" | "prop") =>
    Array.isArray(metadata[`${kind}Aliases`]) ? metadata[`${kind}Aliases`].map(String).filter(Boolean) : [];

/** Presentation fields are copied only from an exact, verified source. No name-based writes. */
export function resolveSharedIdentity(db:BackendDatabase,dramaId:string,kind:"character"|"scene"|"prop",
    _name:string,_aliases:string[]=[],source?:SharedIdentitySource):SharedIdentityResolution|undefined {
    if (!dramaId || !source?.sourceProjectId || !source.sourceNodeId || source.dramaId && dramaId!==source.dramaId) return;
    const r=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:source.sourceProjectId},kind,...source,dramaId});
    if(r.status!=="resolved")return;
    const n=(db.getCanvasProject(r.canonical.sourceProjectId)?.nodes as Record<string,any>[]||[]).find(n=>n.id===r.canonical.sourceNodeId);
    if(!n)return;
    const m=record(n.metadata),productionAssetId=sharedPaid(m,kind);
    if(!productionAssetId)return;
    return {productionAssetId,canonicalName:String(m[kind+"CanonicalName"]||""),aliases:sharedAliases(m,kind)};
}

/** Validate a particular node's identity without requiring its ID to equal another projection's ID. */
export function validateSharedAssetNodeSource(db: BackendDatabase, projectId: string, source: SharedAssetIdentity, nodeId: string) {
    const sourceNode = validateSharedAssetSourceIdentity(db, projectId, source);
    const node = (db.getCanvasProject(projectId)?.nodes as Record<string, any>[] || []).find(item => item.id === nodeId);
    if (!node) throw new Error(`共享素材「${source.assetId || nodeId}」在制作画布上的绑定节点 ${nodeId} 不存在`);
    if (!sharedAssetNodeMatchesSource(node, source)) throw new Error(`共享素材「${source.assetId || nodeId}」的分集节点没有绑定当前共享来源`);
    return { sourceNode, node };
}

/** A changed or newly attached identity needs corroboration for all four fields. Historical
 * unchanged identities keep their original read/restore contract; no read rewrites a snapshot. */
export function requireNewSharedAssetSource(db:BackendDatabase,projectId:string,source:SharedAssetIdentity,kind:string) {
    if(!isSharedKind(kind)) throw new Error("共享来源必须声明角色、场景或道具类型");
    const r=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:projectId},kind,...source});
    if(r.status!=="resolved")throw Object.assign(new Error("无法验证共享资产 ID、来源节点和剧目是否指向同一对象"),{code:r.code,status:409});
    return r.canonical;
}
/** Check the one authoritative source pointer without requiring a copied or adopted media node. */
export function validateSharedAssetSourceIdentity(db: BackendDatabase, projectId: string, source: SharedAssetIdentity) {
    const episode = db.getDramaEpisodeByCanvasId(projectId);
    const consumer = productionCanvasContext(db, projectId), canonical = productionCanvasContext(db, source.sourceProjectId);
    const name = source.assetId || source.sourceNodeId;
    const selfOwnedSharedCanvas = consumer.role === "shared-assets" && projectId === source.sourceProjectId && consumer.dramaId === source.dramaId;
    if ((!selfOwnedSharedCanvas && (!episode || episode.dramaId !== source.dramaId || consumer.dramaId !== source.dramaId))
        || canonical.dramaId !== source.dramaId || canonical.role !== "shared-assets") {
        throw new Error(`共享素材「${name}」的分集或来源画布不属于当前剧目`);
    }
    const redirects=sharedNodeAlias(db,source.sourceProjectId,source.sourceNodeId);
    let address=source.sourceNodeId;
    if (redirects.length) {
        const exact=redirects.map(r=>resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:projectId},kind:r.kind,...source})).filter(r=>r.status==="resolved");
        if(exact.length!==1) throw new Error(`共享素材「${name}」历史来源无法验证`);
        address=exact[0].canonical.sourceNodeId;
    }
    const sourceNode = (db.getCanvasProject(source.sourceProjectId)?.nodes as Record<string, any>[] || []).find(item => item.id === address);
    if (!sourceNode) throw new Error(`共享素材「${name}」的当前共享来源节点不存在`);
    const type = String(sourceNode.type || ""), md = (sourceNode.metadata || {}) as Record<string, unknown>;
    // 共享画布上部分角色图是「生成配置」节点（type=config），但 productionAssetId + 归档 storageKey
    // 就是该资产的真实共享来源；只认 character/scene/prop 会让这些资产在重拆镜写稿时被整批拒绝。
    const configSource = type === "config" && String(md.productionAssetId || "") === String(source.assetId || "")
        && String(md.storageKey || "").startsWith("image:");
    if (!["character", "scene", "prop"].includes(type) && !configSource) throw new Error(`共享素材「${name}」当前来源节点类型不支持`);
    return sourceNode;
}

/** Startup is read-only for historical sources. The projection worker handles only recorded changes. */
export class SharedAssetCoordinator {
    constructor(_db:BackendDatabase) {}
    start() { return () => {}; }
}
