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
import { resolveExactSharedIdentity, isSharedKind, type ExactSource, type SharedKind } from "./shared-identity.js";
import { decodeStoredJson } from "../json-storage.js";

type Row = Record<string, any>;

export type ImportWorkAsset = {
    sourceNodeId: string;
    kind: "character" | "scene" | "prop";
    name: string;
    description?: string;
    aliases?: string[];
    storageKeys: string[];
    /** Deliberately create/keep a distinct target identity despite a name match. */
    independent?: boolean;
    replacement?: ImportWorkReplacement;
};
export type ImportWorkReplacement = {
    targetNodeId: string; sourceAssetId: string; targetAssetId: string;
    sourceIdentityRevision: number; sourceRevision: number;
    targetIdentityRevision: number; targetSourceRevision: number; confirmed: true;
};
export type ImportWorkCandidate = {
    sourceNodeId: string; kind: SharedKind; name: string;
    sourceAssetId: string; sourceIdentityRevision: number; sourceRevision: number;
    targets: Array<{ targetNodeId: string; name: string; assetId: string; targetIdentityRevision: number;
        targetSourceRevision: number; storageKey?: string; selectable: boolean; reason?: string }>;
};

export type ImportWorkAssetsInput = {
    sourceDramaId: string;
    assets: ImportWorkAsset[];
    /** Names only produce candidate suggestions; they never authorize a merge. */
    matchByName?: boolean;
    /** Deprecated compatibility flag: never authorizes a write without per-asset replacement proof. */
    replaceExisting?: boolean;
    previewOnly?: boolean;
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
    candidates: ImportWorkCandidate[];
    nodes: Array<{ nodeId: string; kind: string; name: string }>;
};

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
        if (!media || !media.mimeType?.startsWith("image/") || !fs.existsSync(media.filePath)) {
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
        if(media.sha256 && media.sha256!==sha256) { skipped.push({item,reason:"来源归档 SHA256 不一致"}); continue; }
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

function identity(db: BackendDatabase, projectId:string, nodeId:string, kind:SharedKind) {
    const hit=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:projectId},kind,sourceProjectId:projectId,sourceNodeId:nodeId});
    return hit.status==="resolved" && hit.canonical.sourceNodeId===nodeId ? hit : undefined;
}

function sourceImages(node:Row, kind:SharedKind): Row[] {
    const md=node.metadata||{};
    return (kind==="character" ? Array.isArray(md.characterImages)?md.characterImages:[] : [md[kind+"Image"]]).filter(Boolean);
}

function replacementBlocker(db:BackendDatabase, projectId:string, node:Row, kind:SharedKind, donor:ExactSource) {
    const md=node.metadata||{}, from=md.importedFrom;
    if (from && (text(from.dramaId)!==donor.dramaId || text(from.canvasId)!==donor.sourceProjectId || text(from.nodeId)!==donor.sourceNodeId
        || from.assetId && from.assetId!==donor.assetId)) return "已有另一来源；请保留其独立身份";
    if (md.sharedAssetReference || md.sharedAssetOrigin) return "该节点是投影而非权威来源";
    if (md.locked || sourceImages(node,kind).some(img=>img.locked && img.storageKey===currentImageKey(node,kind))) return "已锁定当前参考图";
    const prod=db.db.prepare("SELECT draft_json FROM canvas_productions WHERE project_id=?").get(projectId);
    if (prod) {
        const current=decodeStoredJson<Row>(prod.draft_json);
        if (Object.values(current.director?.assets||{}).some((a:any)=>a.nodeId===node.id&&a.status==="approved")) return "已锁定的正式设定";
    }
    return undefined;
}

/** Preserve every old image, including the selected look and its original metadata. Fail atomically on any unreadable old asset. */
function preserveOldVersions(db: BackendDatabase, canonical:ExactSource, node:Row, kind:SharedKind, revision:number) {
    const current=sourceImages(node,kind), seen=new Set<string>();
    for(const image of current) {
        const key=text(image.storageKey);
        if(!key) throw new Error("旧参考图未归档；未替换设定");
        if(seen.has(key)) continue;
        seen.add(key);
        const media=db.getMediaFile(key);
        if(!media||!media.mimeType?.startsWith("image/")||!fs.existsSync(media.filePath)) throw new Error("旧参考图归档不存在；未替换设定");
        const bytes=fs.readFileSync(media.filePath);
        const sha=crypto.createHash("sha256").update(bytes).digest("hex");
        if(media.sha256 && media.sha256!==sha) throw new Error("旧参考图归档校验失败；未替换设定");
        const versionId="version-"+stableId(canonical.sourceProjectId,canonical.sourceNodeId,String(revision),key,sha);
        const metadata={...(node.metadata||{}),storageKey:key,sha256:sha};
        // Full history (not merely the old primary) preserves roles, pinned IDs, look ranges, descriptions.
        const snapshot={title:String(node.title||entityNameOf(node,kind)),type:kind,metadata};
        const version=db.db.prepare("SELECT sha256, source_project_id, source_node_id FROM drama_asset_versions WHERE drama_id=? AND asset_id=? AND source_version=? AND storage_key=?")
            .get(canonical.dramaId,canonical.assetId,revision,key);
        if(version) {
            if(version.sha256!==sha||version.source_project_id!==canonical.sourceProjectId||version.source_node_id!==canonical.sourceNodeId) throw new Error("旧参考图版本存在冲突；未替换设定");
            continue;
        }
        db.db.prepare(`INSERT INTO drama_asset_versions (id,drama_id,asset_id,source_project_id,source_node_id,source_version,storage_key,sha256,snapshot_json,evidence,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,'',?)`).run(versionId,canonical.dramaId,canonical.assetId,canonical.sourceProjectId,canonical.sourceNodeId,revision,key,sha,JSON.stringify(snapshot),new Date().toISOString());
    }
}

function existingImportProven(node:Row, donor:ExactSource) {
    const from=node.metadata?.importedFrom;
    return from && from.dramaId===donor.dramaId && from.canvasId===donor.sourceProjectId && from.nodeId===donor.sourceNodeId && (!from.assetId || from.assetId===donor.assetId);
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
    if (!targetProjectId || !db.getCanvasProject(targetProjectId)) targetProjectId="";
    if (targetProjectId && productionCanvasContext(db, targetProjectId).role !== "shared-assets") {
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

    const assets = Array.isArray(input?.assets) ? input.assets : [];
    if (!assets.length) throw new Error("IMPORT_WORK_ASSETS_INVALID: assets 必填且非空");

    const skipped: ImportWorkAssetsResult["skipped"] = [];
    const nodes: ImportWorkAssetsResult["nodes"] = [];
    const candidates: ImportWorkCandidate[]=[];
    let imported = 0;
    let replaced = 0;

    for (const asset of assets) {
        const sourceNodeId = text(asset?.sourceNodeId);
        const kind = text(asset?.kind);
        const name = text(asset?.name);
        const item = `${sourceDramaId}:${sourceNodeId || "<missing>"}`;
        if (!sourceNodeId || !isSharedKind(kind) || !name) {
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

        const donor=identity(db,sourceProjectId,sourceNodeId,kind);
        if(!donor) { skipped.push({item,reason:"来源不是可核实的权威共享资产；未导入"}); continue; }
        const donorKeys=new Set(sourceImages(sourceNode,kind).map(img=>text(img.storageKey)));
        const requested=Array.from(new Set((Array.isArray(asset.storageKeys)?asset.storageKeys:[]).map(text).filter(Boolean)));
        if(requested.some(key=>!donorKeys.has(key))) { skipped.push({item,reason:"所选参考图不属于该来源；未导入"}); continue; }
        const targetNodes = ((targetProjectId?db.getCanvasProject(targetProjectId)?.nodes:[])||[]) as Row[];
        const digest = stableId(sourceDramaId, sourceNodeId, targetDramaId);
        const targetNodeId = `shared-import-${digest}`;
        const operationId = `import-work-assets:${sourceDramaId}:${sourceNodeId}:${targetDramaId}`;
        if(asset.independent && asset.replacement) { skipped.push({item,reason:"独立创建和替换不能同时选择"}); continue; }
        const retained=targetNodes.find(node=>node.id===targetNodeId);
        if(retained) {
            if(!existingImportProven(retained,donor.canonical)||!identity(db,targetProjectId,targetNodeId,kind)) {
                skipped.push({item,reason:"目标 ID 已被另一身份占用；未导入"}); continue;
            }
            if(!asset.replacement && !input.previewOnly) {
                skipped.push({item,reason:"已导入（幂等跳过）"}); nodes.push({nodeId:targetNodeId,kind,name}); continue;
            }
        }

        // Use the source's actual identity name, not request-supplied labels, for suggestions only.
        const matches=targetNodes.filter(node=>nameMatches(node,kind,entityNameOf(sourceNode,kind),targetNodeId));
        if(retained && !matches.includes(retained)) matches.push(retained);
        const candidate:ImportWorkCandidate={sourceNodeId,kind,name,sourceAssetId:donor.canonical.assetId,
            sourceIdentityRevision:donor.identityRevision,sourceRevision:donor.sourceRevision,
            targets:matches.map(node=>{
                const hit=identity(db,targetProjectId,String(node.id),kind);
                const reason=!hit?"目标没有唯一权威共享身份":replacementBlocker(db,targetProjectId,node,kind,donor.canonical);
                const storageKey=currentImageKey(node,kind);
                return {targetNodeId:String(node.id),name:entityNameOf(node,kind),assetId:hit?.canonical.assetId||"",
                    targetIdentityRevision:hit?.identityRevision||0,targetSourceRevision:hit?.sourceRevision||0,
                    selectable:!reason,...(reason?{reason}:{}),...(storageKey?{storageKey}:{})};
            })};
        candidates.push(candidate);
        if(input.previewOnly) continue;
        const replacement=asset.replacement;
        if(!replacement && !asset.independent && input.matchByName && matches.length) {
            skipped.push({item,reason:matches.length>1?"同名设定不唯一，请明确选择目标或独立创建":"保留本季原设定；请选择精确替换目标或独立创建"});
            continue;
        }
        const images=realImages(db,requested,name,item,skipped).map((img):Row=>{
            const old=sourceImages(sourceNode,kind).find(row=>row.storageKey===img.storageKey);
            return {...(old||{}),...img, name:text(old?.name)||img.name};
        });
        // Partial uploads must never appear as a successful requested replacement.
        if(requested.length!==images.length){skipped.push({item,reason:"选择的来源图未全部归档；未导入"});continue;}
        if(replacement) {
            const matched=targetNodes.find(node=>node.id===replacement.targetNodeId && node.type===kind);
            const target=matched&&identity(db,targetProjectId,String(matched.id),kind);
            const opId=operationId+":replace:"+stableId(replacement.targetNodeId,replacement.sourceAssetId,replacement.targetAssetId,
                String(replacement.sourceIdentityRevision),String(replacement.sourceRevision),String(replacement.targetIdentityRevision),String(replacement.targetSourceRevision),JSON.stringify(requested));
            if(matched&&target&&existingImportProven(matched,donor.canonical)&&db.db.prepare("SELECT 1 FROM canvas_command_receipts WHERE operation_id=? AND project_id=?").get(opId,targetProjectId)) {
                skipped.push({item,reason:"原替换已提交（幂等跳过）"}); nodes.push({nodeId:matched.id,kind,name}); continue;
            }
            if(!matched||!target||replacement.confirmed!==true||target.canonical.assetId!==replacement.targetAssetId
                ||donor.canonical.assetId!==replacement.sourceAssetId||replacement.sourceIdentityRevision!==donor.identityRevision
                ||replacement.sourceRevision!==donor.sourceRevision||replacement.targetIdentityRevision!==target.identityRevision
                ||replacement.targetSourceRevision!==target.sourceRevision) {
                skipped.push({item,reason:"来源、目标身份或图片版本已变化，请重新预览后确认"}); continue;
            }
            const blocker=replacementBlocker(db,targetProjectId,matched,kind,donor.canonical);
            if(blocker) {skipped.push({item,reason:blocker});continue;}
            if(!images.length) {skipped.push({item,reason:"源图归档缺失，未替换"});continue;}
            const selectedSourceImage=images.find(i=>i.storageKey===currentImageKey(sourceNode,kind))||images[0];
            const oldImages=sourceImages(matched,kind), history=[...oldImages];
            if(kind==="character") for(const img of images) {
                if(!history.some(old=>old.storageKey===img.storageKey)) {
                    if(history.some(old=>old.id===img.id)) img.id="import-image:"+stableId(donor.canonical.assetId,img.storageKey,opId);
                    history.push(img);
                }
            }
            const revision=Number(db.getCanvasProject(targetProjectId)!.revision||0);
            const patch:Row={
                ...(kind==="character"?{characterImages:history,characterPrimaryIndex:history.findIndex(i=>i.storageKey===selectedSourceImage.storageKey)}:{}),
                ...(kind==="scene"?{sceneImage:selectedSourceImage}:{}),
                ...(kind==="prop"?{propImage:selectedSourceImage}:{}),
                importedFrom:{dramaId:sourceDramaId,canvasId:sourceProjectId,nodeId:sourceNodeId,assetId:donor.canonical.assetId},
            };
            try {
                db.applyCanvasProjectOperations(targetProjectId,revision,[{type:"update_node",id:String(matched.id),metadata:patch}],{
                    operationId:opId,runtimeWrite:true,strictRevision:true,
                    persistSharedMediaVersion:()=>{
                        const sourceNow=identity(db,sourceProjectId,sourceNodeId,kind);
                        const targetNow=identity(db,targetProjectId,String(matched.id),kind);
                        if(!sourceNow||!targetNow||sourceNow.canonical.assetId!==donor.canonical.assetId||sourceNow.identityRevision!==donor.identityRevision
                           ||sourceNow.sourceRevision!==donor.sourceRevision||targetNow.canonical.assetId!==target.canonical.assetId)
                            throw new Error("共享身份在提交期间已变化；未替换设定");
                        preserveOldVersions(db,target.canonical,matched,kind,revision);
                    },
                    source:{kind:"system",clientId:"drama:import-work-assets",label:"明确选择设定并替换当前参考图"},
                });
            } catch(error) {skipped.push({item,reason:"替换未提交："+(error instanceof Error?error.message:String(error))}); continue;}
            nodes.push({nodeId:String(matched.id),kind,name});replaced++;imported++;continue;
        }
        if(!targetProjectId) targetProjectId=ensureProductionCanvas(db,"shared-assets",targetDramaId).project.id;
        const sourceMeta: Row = sourceNode.metadata || {};
        const description = text(asset.description) || text(sourceMeta.characterDescription || sourceMeta.sceneDescription || sourceMeta.propDescription);
        const aliases = Array.isArray(asset.aliases) && asset.aliases.length
            ? asset.aliases.map(text).filter(Boolean)
            : (Array.isArray(sourceMeta.characterAliases) ? sourceMeta.characterAliases.map(text).filter(Boolean) : []);
        const canonicalName = text(sourceMeta.characterCanonicalName || sourceMeta.sceneName || sourceMeta.propName) || name;
        const productionAssetId = `AC-import-${digest}`;
        const selected=images.find(i=>i.storageKey===currentImageKey(sourceNode,kind))||images[0];
        const primary = selected;
        const primaryIndex = selected?images.indexOf(selected):0;

        // libraryAssetNode 产出规范实体节点 metadata；再补本项目真值字段。
        const data: Row = kind === "character"
            ? { name, description, aliases, images, primaryIndex }
            : { name, description, image: primary };
        const generated = libraryAssetNode({ id: productionAssetId, kind, title: name, data });
        const metadata: Row = {
            ...(generated.metadata || {}),
            productionAssetId,
            status: "success",
            importedFrom: { dramaId: sourceDramaId, canvasId: sourceProjectId, nodeId: sourceNodeId, assetId: donor.canonical.assetId },
            ...(kind === "character" ? {
                characterName: name, characterDescription: description, characterAliases: aliases,
                characterCanonicalName: canonicalName, characterImages: images,
                characterPrimaryIndex: primaryIndex, characterAssetId: productionAssetId,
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
        imported += 1;
        nodes.push({ nodeId: targetNodeId, kind, name });
    }

    return { ok: true, imported, replaced, skipped, skippedCount: skipped.length, nodes,candidates };
}
