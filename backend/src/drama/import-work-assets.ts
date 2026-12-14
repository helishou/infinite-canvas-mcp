/**
 * 跨作品素材导入：把「其他剧目共享画布」上真实存在的 character/scene/prop 节点
 * 复制成本剧目共享画布上的实体节点（影策 cast-project-import 的后端真链路）。
 *
 * 硬约束：
 *  - 只复制真实存在的源节点与真实归档媒体（db.getMediaFile + 文件字节），绝不编造 storageKey/图片；
 *  - 源节点必须在源共享画布上存在且 type 与请求一致，防止伪造 sourceNodeId；
 *  - operationId = 源剧目 + 源节点 + 目标剧目，固定；节点 id 也由同一组输入派生，
 *    因此重复导入不会在目标画布产生重复节点（幂等）；
 *  - 只写共享资产画布，不触碰分集制作稿 / H3 段 / 成片绑定。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { libraryAssetNode } from "@basketikun/canvas-agent/shared-asset-reference";
import { normalizeAssetName } from "@basketikun/canvas-agent/drama/asset-extract";
import type { BackendDatabase } from "../db.js";
import { ensureProductionCanvas, productionCanvasContext } from "./production-canvas.js";

type Row = Record<string, any>;

export type ImportWorkAsset = {
    sourceNodeId: string;
    kind: "character" | "scene" | "prop";
    name: string;
    description?: string;
    aliases?: string[];
    storageKeys: string[];
};

export type ImportWorkAssetsInput = {
    sourceDramaId: string;
    assets: ImportWorkAsset[];
    /** 影策 cast-project-import matchByName：按同类型同名称合并到本作品已有设定，缺少的才新增。默认 false（只按稳定 sourceNodeId 幂等）。 */
    matchByName?: boolean;
    /** 影策 replaceExisting：同名合并时替换已有参考图，旧图保留在版本记录；仅 matchByName=true 时生效。 */
    replaceExisting?: boolean;
};

export type ImportWorkAssetsResult = {
    ok: true;
    /** 成功新增/替换的节点数（不含幂等跳过）。 */
    imported: number;
    /** 同名合并替换了已有设定参考图的节点数。 */
    replaced: number;
    /** 跳过明细：伪造/不存在的源节点、类型不符、媒体缺失、已导入、同名冲突保护。 */
    skipped: Array<{ item: string; reason: string }>;
    /** 与 skipped 同长度的计数，便于只关心数量的调用方。 */
    skippedCount: number;
    nodes: Array<{ nodeId: string; kind: string; name: string }>;
};

const ENTITY_KINDS = ["character", "scene", "prop"] as const;
const text = (value: unknown) => String(value ?? "").trim();

function stableId(...parts: string[]) {
    return crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
}

/** 图片一律来自真实归档媒体；缺失的 storageKey 只跳过，绝不写入占位图。 */
function realImages(db: BackendDatabase, storageKeys: unknown, name: string, item: string, skipped: ImportWorkAssetsResult["skipped"]) {
    const images: Row[] = [];
    for (const raw of Array.isArray(storageKeys) ? storageKeys : []) {
        const storageKey = text(raw);
        if (!storageKey) continue;
        const media = db.getMediaFile(storageKey);
        if (!media || !fs.existsSync(media.filePath)) {
            skipped.push({ item: `${item}:${storageKey}`, reason: "归档媒体不存在，已跳过该图" });
            continue;
        }
        let sha256: string;
        try {
            sha256 = crypto.createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex");
        } catch {
            skipped.push({ item: `${item}:${storageKey}`, reason: "归档媒体读取失败，已跳过该图" });
            continue;
        }
        const url = `/media/${encodeURIComponent(storageKey)}`;
        const width = Number(media.width || 0), height = Number(media.height || 0);
        images.push({
            id: `import-image:${storageKey}`, status: "success", storageKey, url, content: url, source: "canvas",
            name, sha256, naturalWidth: width, naturalHeight: height, width, height,
            bytes: Number(media.bytes || 0), mimeType: String(media.mimeType || "image/png"),
        });
    }
    return images;
}

/** 节点上的权威实体名（对齐 canvas-contracts：以 ${kind}Name / characterName 为权威，标题只兜底）。 */
function entityNameOf(node: Row, kind: string): string {
    const md = node.metadata || {};
    return text(md[`${kind}Name`] || md.characterName || node.title);
}

/** 目标节点的当前权威图 storageKey（对齐共享资产唯一当前选择：characterImages[primary] / sceneImage / propImage）。 */
function currentImageKey(node: Row, kind: string): string {
    const md = node.metadata || {};
    if (kind === "character") {
        const images = Array.isArray(md.characterImages) ? md.characterImages : [];
        const at = Number(md.characterPrimaryIndex || 0);
        return text(images[at >= 0 && at < images.length ? at : 0]?.storageKey);
    }
    return text(kind === "scene" ? md.sceneImage?.storageKey : md.propImage?.storageKey);
}

/** 同名合并替换前把旧图写入版本记录（追溯信息，失败不改变导入结果）。 */
function preserveOldVersion(db: BackendDatabase, targetProjectId: string, targetDramaId: string, node: Row, kind: string, item: string, skipped: ImportWorkAssetsResult["skipped"]) {
    const oldKey = currentImageKey(node, kind);
    if (!oldKey) return;
    try {
        const media = db.getMediaFile(oldKey);
        if (!media || !fs.existsSync(media.filePath)) {
            skipped.push({ item: `${item}:${oldKey}`, reason: "旧图归档不存在，未写入版本记录" });
            return;
        }
        const sha256 = crypto.createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex");
        const md = node.metadata || {};
        const assetId = text(md.productionAssetId || md.characterAssetId) || `shared-import-${stableId(targetDramaId, String(node.id))}`;
        const versionId = `version-${stableId(targetProjectId, String(node.id), oldKey, sha256)}`;
        const snapshot = { title: String(node.title || entityNameOf(node, kind)), type: kind,
            metadata: { storageKey: oldKey, sha256, ...(kind === "character" ? { characterName: entityNameOf(node, kind), characterImages: [md.characterImages?.[Number(md.characterPrimaryIndex || 0)]].filter(Boolean), characterPrimaryIndex: 0 } : {}) } };
        db.db.prepare(`INSERT OR IGNORE INTO drama_asset_versions
            (id, drama_id, asset_id, source_project_id, source_node_id, source_version, storage_key, sha256, snapshot_json, evidence, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(versionId, targetDramaId, assetId, targetProjectId, String(node.id), 1, oldKey, sha256, JSON.stringify(snapshot), "", new Date().toISOString());
    } catch {
        // 版本记录是追溯信息，写失败不改变导入结果。
    }
}

/** 同名候选：同类型、同权威名（normalizeAssetName）、且不是本次幂等派生的导入节点。 */
function nameMatches(node: Row, kind: string, name: string, excludeId: string): boolean {
    if (String(node.id) === excludeId || String(node.type || "") !== kind) return false;
    return normalizeAssetName(entityNameOf(node, kind)) === normalizeAssetName(name);
}

/**
 * 复制其他作品共享画布上的资产节点到目标剧目的共享画布。
 * 目标剧目没有共享画布时用 ensureProductionCanvas("shared-assets") 语义补建（只建空画布）。
 */
export function importWorkAssets(db: BackendDatabase, dramaId: string, input: ImportWorkAssetsInput): ImportWorkAssetsResult {
    const targetDramaId = text(dramaId);
    const sourceDramaId = text(input?.sourceDramaId);
    if (!targetDramaId || !sourceDramaId) throw new Error("IMPORT_WORK_ASSETS_INVALID: dramaId/sourceDramaId 必填");
    if (targetDramaId === sourceDramaId) throw new Error("IMPORT_WORK_ASSETS_SAME_DRAMA: 不能从当前剧目自身导入");

    // 1) 目标共享画布：ensure 语义（有则复用，无则只建空画布）。
    const targetDrama = db.db.prepare("SELECT folder_id, shared_asset_canvas_id FROM drama_projects WHERE folder_id=?")
        .get(targetDramaId) as { folder_id: string; shared_asset_canvas_id: string | null } | undefined;
    if (!targetDrama) throw new Error(`IMPORT_WORK_ASSETS_TARGET_NOT_FOUND: 目标剧目不存在 ${targetDramaId}`);
    let targetProjectId = text(targetDrama.shared_asset_canvas_id);
    if (!targetProjectId || !db.getCanvasProject(targetProjectId)) {
        targetProjectId = ensureProductionCanvas(db, "shared-assets", targetDramaId).project.id;
    }
    if (productionCanvasContext(db, targetProjectId).role !== "shared-assets") {
        throw new Error("IMPORT_WORK_ASSETS_TARGET_NOT_SHARED_CANVAS: 目标画布不是共享资产画布");
    }

    // 2) 源共享画布：只读，绝不补建/改写。
    const sourceDrama = db.db.prepare("SELECT folder_id, shared_asset_canvas_id FROM drama_projects WHERE folder_id=?")
        .get(sourceDramaId) as { folder_id: string; shared_asset_canvas_id: string | null } | undefined;
    if (!sourceDrama) throw new Error(`IMPORT_WORK_ASSETS_SOURCE_NOT_FOUND: 源剧目不存在 ${sourceDramaId}`);
    const sourceProjectId = text(sourceDrama.shared_asset_canvas_id);
    if (!sourceProjectId || !db.getCanvasProject(sourceProjectId)) {
        throw new Error(`IMPORT_WORK_ASSETS_SOURCE_CANVAS_MISSING: 源剧目共享画布不存在 ${sourceDramaId}`);
    }
    if (productionCanvasContext(db, sourceProjectId).role !== "shared-assets") {
        throw new Error("IMPORT_WORK_ASSETS_SOURCE_NOT_SHARED_CANVAS: 源画布不是共享资产画布");
    }
    const sourceNodes = ((db.getCanvasProject(sourceProjectId)?.nodes as Row[] | undefined) || []).filter(Boolean);
    const targetNodes = ((db.getCanvasProject(targetProjectId)?.nodes as Row[] | undefined) || []).filter(Boolean);

    const assets = Array.isArray(input?.assets) ? input.assets : [];
    if (!assets.length) throw new Error("IMPORT_WORK_ASSETS_INVALID: assets 必填且非空");

    const skipped: ImportWorkAssetsResult["skipped"] = [];
    const nodes: ImportWorkAssetsResult["nodes"] = [];
    let imported = 0;
    let replaced = 0;

    for (const asset of assets) {
        const sourceNodeId = text(asset?.sourceNodeId);
        const kind = text(asset?.kind);
        const name = text(asset?.name);
        const item = `${sourceDramaId}:${sourceNodeId || "<missing>"}`;
        if (!sourceNodeId || !(ENTITY_KINDS as readonly string[]).includes(kind) || !name) {
            skipped.push({ item, reason: "sourceNodeId/kind/name 无效" });
            continue;
        }
        // 防伪造：源节点必须真实存在，且类型与请求一致。
        const sourceNode = sourceNodes.find(node => String(node.id) === sourceNodeId);
        if (!sourceNode) {
            skipped.push({ item, reason: "源共享画布上不存在该节点" });
            continue;
        }
        const sourceKind = String(sourceNode.type || "");
        if (sourceKind !== kind) {
            skipped.push({ item, reason: `源节点类型 ${sourceKind || "空"} 与请求 ${kind} 不符` });
            continue;
        }

        const digest = stableId(sourceDramaId, sourceNodeId, targetDramaId);
        const targetNodeId = `shared-import-${digest}`;
        const operationId = `import-work-assets:${sourceDramaId}:${sourceNodeId}:${targetDramaId}`;
        // 幂等：节点 id 由同一组输入派生，已存在就只回报，不再写画布（避免重复节点）。
        if (targetNodes.some(node => String(node.id) === targetNodeId)) {
            skipped.push({ item, reason: "已导入（幂等跳过）" });
            nodes.push({ nodeId: targetNodeId, kind, name });
            continue;
        }

        // 影策 matchByName：合并到本作品已有同类型同名设定（严格保护：同名不唯一/已关联来源拒绝）。
        const existing = input?.matchByName ? targetNodes.filter(node => nameMatches(node, kind, name, targetNodeId)) : [];
        if (existing.length > 1) {
            skipped.push({ item, reason: "同名设定不唯一，请关闭同名匹配或先修改重名设定" });
            continue;
        }
        const matched = existing[0];
        if (matched) {
            const from = (matched.metadata || {}).importedFrom;
            if (from && typeof from === "object" && (text((from as Row).dramaId) !== sourceDramaId || text((from as Row).nodeId) !== sourceNodeId)) {
                skipped.push({ item, reason: "同名设定已关联另一来源，请关闭同名匹配后重试" });
                continue;
            }
            if (!input?.replaceExisting && currentImageKey(matched, kind)) {
                skipped.push({ item, reason: "保留本季已有参考图（未启用替换）" });
                nodes.push({ nodeId: String(matched.id), kind, name });
                continue;
            }
            // replaceExisting：旧图先留版本，再把源图写到该实体节点（走 ops，runtimeWrite）。
            const images = realImages(db, asset.storageKeys, name, item, skipped);
            if (!images.length) {
                skipped.push({ item, reason: "源图归档缺失，未替换同名设定" });
                continue;
            }
            preserveOldVersion(db, targetProjectId, targetDramaId, matched, kind, item, skipped);
            const md = matched.metadata || {};
            const patch: Row = {
                ...(kind === "character" ? { characterImages: images, characterPrimaryIndex: 0 } : {}),
                ...(kind === "scene" ? { sceneImage: images[0] } : {}),
                ...(kind === "prop" ? { propImage: images[0] } : {}),
                importedFrom: { dramaId: sourceDramaId, canvasId: sourceProjectId, nodeId: sourceNodeId },
            };
            db.applyCanvasProjectOperations(targetProjectId, undefined, [{ type: "update_node", id: String(matched.id), metadata: patch }], {
                operationId: `${operationId}:replace:${String(matched.id)}`,
                runtimeWrite: true,
                source: { kind: "system", clientId: "drama:import-work-assets", label: "同名设定合并替换参考图" },
            });
            nodes.push({ nodeId: String(matched.id), kind, name });
            replaced += 1;
            imported += 1;
            continue;
        }

        const images = realImages(db, asset.storageKeys, name, item, skipped);
        const sourceMeta: Row = sourceNode.metadata || {};
        const description = text(asset.description) || text(sourceMeta.characterDescription || sourceMeta.sceneDescription || sourceMeta.propDescription);
        const aliases = Array.isArray(asset.aliases) && asset.aliases.length
            ? asset.aliases.map(text).filter(Boolean)
            : (Array.isArray(sourceMeta.characterAliases) ? sourceMeta.characterAliases.map(text).filter(Boolean) : []);
        const canonicalName = text(sourceMeta.characterCanonicalName || sourceMeta.sceneName || sourceMeta.propName) || name;
        const productionAssetId = text(sourceMeta.productionAssetId) || `AC-${digest}`;
        const primary = images[0];

        // libraryAssetNode 产出规范实体节点 metadata；再补本项目真值字段。
        const data: Row = kind === "character"
            ? { name, description, aliases, images, primaryIndex: 0 }
            : { name, description, image: primary };
        const generated = libraryAssetNode({ id: productionAssetId, kind, title: name, data });
        const metadata: Row = {
            ...(generated.metadata || {}),
            productionAssetId,
            status: "success",
            importedFrom: { dramaId: sourceDramaId, canvasId: sourceProjectId, nodeId: sourceNodeId },
            ...(kind === "character" ? {
                characterName: name, characterDescription: description, characterAliases: aliases,
                characterCanonicalName: canonicalName, characterImages: images,
                characterPrimaryIndex: 0, characterAssetId: productionAssetId,
            } : {}),
            ...(kind === "scene" ? {
                sceneName: name, sceneDescription: description, sceneCanonicalName: canonicalName,
                ...(primary ? { sceneImage: primary } : {}),
            } : {}),
            ...(kind === "prop" ? {
                propName: name, propDescription: description, propCanonicalName: canonicalName,
                ...(primary ? { propImage: primary } : {}),
            } : {}),
        };
        // 位置由 nodeId 派生，与画布现状无关，保证重复导入的单一写请求指纹一致。
        const seed = parseInt(digest.slice(0, 8), 16);
        const position = { x: 80 + (seed % 8) * 380, y: 80 + (Math.floor(seed / 8) % 6) * 420 };
        db.applyCanvasProjectOperations(targetProjectId, undefined, [{
            type: "add_node", id: targetNodeId, nodeType: kind, title: name,
            position, width: 340, height: 360, metadata,
        }], {
            operationId,
            runtimeWrite: true,
            source: { kind: "system", clientId: "drama:import-work-assets", label: "跨作品素材导入" },
        });
        targetNodes.push({ id: targetNodeId });
        imported += 1;
        nodes.push({ nodeId: targetNodeId, kind, name });
    }

    return { ok: true, imported, replaced, skipped, skippedCount: skipped.length, nodes };
}
