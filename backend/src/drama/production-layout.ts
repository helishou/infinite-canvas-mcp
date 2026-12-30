import { productionEntities } from "@basketikun/canvas-agent/drama/production-contract";
import { entityNodeId } from "./entity-nodes.js";
import crypto from "node:crypto";
import { readH3Layout } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { canonicalProduction, productionLayoutPlanSchema, productionSceneEntries, type EpisodeProductionData, type ProductionLayoutPlan, type ProductionLayoutUnit } from "@basketikun/canvas-agent/drama/production-contract";
import { productionScriptNodes } from "./script-nodes.js";
import { productionNodePosition, productionLayoutStableId, productionSharedProjectionNodeId, type Position } from "./production-layout-geometry.js";
export { productionAssetPosition, productionNodePosition, productionOutputPosition, productionSceneLayout } from "./production-layout-geometry.js";

/** Resolve the formal scene occurrences consumed by a shot set; unmapped shots cannot inherit a guess. */
export function productionSceneIdsForShots(scenes: ReturnType<typeof productionSceneEntries>, shotIds: readonly string[]) {
    const ids = [...new Set(shotIds.map(String).filter(Boolean))];
    if (!ids.length) return [];
    const matched = new Set<string>();
    for (const shotId of ids) {
        const owners = scenes.filter(scene => scene.shotIds.includes(shotId));
        if (!owners.length) return [];
        owners.forEach(scene => matched.add(scene.id));
    }
    return scenes.filter(scene => matched.has(scene.id)).map(scene => scene.id);
}

/**
 * Reuse the existing episode H3 node when a legacy environment scene id is
 * replaced by its script-occurrence id. Existing clip bindings are the strongest
 * evidence of the scene's physical node; a freshly derived stable ID must not
 * split one scene across a second H3 node during source migration.
 */
export function existingProductionSceneH3NodeId(
    project: Record<string, any>,
    production: EpisodeProductionData,
    owner: { kind: "episode" | "canvas" | "scene"; id: string },
    sceneId: string,
) {
    const scenes = production.director ? productionSceneEntries(production.director.source) : [];
    const scene = scenes.find(item => item.id === sceneId);
    if (!scene) return undefined;
    const nodes = arr(project.nodes);
    const byId = new Map(nodes.map(node => [String(node.id || ""), node]));
    const counts = new Map<string, number>();
    for (const group of production.clipGroups) {
        const groupScenes = productionSceneIdsForShots(scenes, group.shotIds);
        if (groupScenes.length === 1 && groupScenes[0] === sceneId && group.nodeId) {
            counts.set(String(group.nodeId), (counts.get(String(group.nodeId)) || 0) + 1);
        }
    }
    const eligible = (nodeId: string) => {
        const node = byId.get(nodeId), metadata = obj(node?.metadata);
        return node?.type === "minimax-h3:video"
            && metadata.productionOwnerId === owner.id
            && metadata.productionOwnerKind === owner.kind
            && !metadata.productionArchiveLabel;
    };
    const candidates = new Set<string>(counts.keys());
    for (const node of nodes) {
        const metadata = obj(node.metadata), nodeId = String(node.id || "");
        if (metadata.productionOwnerId === owner.id && metadata.productionOwnerKind === owner.kind
            && (metadata.productionSceneId === sceneId || metadata.productionSceneId === scene.environmentId)) candidates.add(nodeId);
    }
    return [...candidates].filter(eligible).sort((left, right) => {
        const leftCount = counts.get(left) || 0, rightCount = counts.get(right) || 0;
        if (leftCount !== rightCount) return rightCount - leftCount;
        const leftMeta = obj(byId.get(left)?.metadata), rightMeta = obj(byId.get(right)?.metadata);
        const leftExact = leftMeta.productionSceneId === sceneId ? 1 : 0;
        const rightExact = rightMeta.productionSceneId === sceneId ? 1 : 0;
        if (leftExact !== rightExact) return rightExact - leftExact;
        return left.localeCompare(right);
    })[0];
}

type Node = Record<string, any>;
type Owner = { kind: "episode" | "canvas" | "scene"; id: string };
type Input = { canvasId: string; owner: Owner; production: EpisodeProductionData; project: Record<string, any>; previous?: ProductionLayoutPlan | null; h3Defaults?: Record<string, unknown> };
type Member = ProductionLayoutUnit["members"][number];
type DraftUnit = { id: string; area: ProductionLayoutUnit["area"]; targets: string[]; sceneId?: string; bounds: { position: Position; size: { width: number; height: number } }; members: Member[]; status?: ProductionLayoutUnit["status"] };
const obj = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const arr = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object") as Record<string, any>[] : [];
const hash = (value: unknown) => crypto.createHash("sha256").update(canonicalProduction(value)).digest("hex");
const size = (value: unknown, fallback: number) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const category = (kind: string) => { const key = kind.toLocaleLowerCase(); return /(style|风格)/.test(key) ? 0 : /(character|wardrobe|outfit|costume|角色|服装)/.test(key) ? 1 : /(scene|环境|场景)/.test(key) ? 2 : /(prop|道具)/.test(key) ? 3 : 4; };

/** Pure whole-production layout compiler. It neither writes nodes nor submits media. */
export function compileProductionLayout({ canvasId, owner, production, project, previous, h3Defaults }: Input): ProductionLayoutPlan {
    const director = production.director;
    const nodes = arr(project.nodes), nodeById = new Map(nodes.map(node => [String(node.id), node]));
    const oldUnits = new Map((previous?.units || []).map(unit => [unit.id, unit]));
    const layout = readH3Layout(h3Defaults?.layout);
    // Existing nodes and reserved plans stay fixed; only new slots inherit saved defaults.
    const videoSize = (nodeId: string) => {
        const node = nodeById.get(nodeId);
        const reserved = oldUnits.get(`video:${nodeId}`)?.members.find(member => member.nodeId === nodeId)?.size;
        return { width: size(node?.width, reserved?.width ?? layout.width ?? 1960), height: size(node?.height, reserved?.height ?? layout.height ?? 1080) };
    };
    const diagnostics: ProductionLayoutPlan["diagnostics"] = [];
    const units = new Map<string, DraftUnit>(), activeIds = new Set<string>();
    const plan = arr(director?.source.asset_plan);
    const scripts = director ? productionScriptNodes(production, owner).filter(script => nodeById.has(script.id)) : [];
    const scenes = director ? productionSceneEntries(director.source) : [];
    const sceneByShot = new Map<string, string>();
    for (const scene of scenes) for (const shotId of scene.shotIds) if (!sceneByShot.has(shotId)) sceneByShot.set(shotId, scene.id);
    const videoGroups: Array<{ group: EpisodeProductionData["clipGroups"][number] | null; sceneId?: string; nodeId: string }> = production.clipGroups.map(group => {
        const sceneIds = productionSceneIdsForShots(scenes, group.shotIds);
        const sceneId = sceneIds.length === 1 ? sceneIds[0] : undefined;
        return { group, sceneId, nodeId: String(group.nodeId || (sceneId ? productionLayoutStableId("production-h3-scene", owner.id, sceneId) : productionLayoutStableId("production-h3", owner.id))) };
    });
    // A formal scene owns its H3 node even before it has any Clip groups.
    for (const scene of scenes) {
        if (videoGroups.some(item => item.sceneId === scene.id)) continue;
        videoGroups.push({ group: null, sceneId: scene.id, nodeId: productionLayoutStableId("production-h3-scene", owner.id, scene.id) });
    }
    const scenesByVideoNode = new Map<string, Set<string>>();
    for (const item of videoGroups) {
        const scenesForNode = scenesByVideoNode.get(item.nodeId) || new Set<string>();
        if (item.sceneId) scenesForNode.add(item.sceneId);
        else scenesForNode.add("");
        scenesByVideoNode.set(item.nodeId, scenesForNode);
    }
    const videoNodeScene = new Map([...scenesByVideoNode].map(([nodeId, sceneIds]) => [nodeId, sceneIds.size === 1 && !sceneIds.has("") ? [...sceneIds][0] : undefined]));
    const videoNodesByScene = new Map<string, string[]>();
    for (const [nodeId, sceneId] of videoNodeScene) if (sceneId) videoNodesByScene.set(sceneId, [...(videoNodesByScene.get(sceneId) || []), nodeId]);
    const scriptByScene = new Map<string, typeof scripts>();
    for (const script of scripts) scriptByScene.set(script.sceneId, [...(scriptByScene.get(script.sceneId) || []), script]);
    const inputAssetByShot = director?.shotInputs || {};
    const shotsByKeyframeAsset = new Map<string, string[]>();
    for (const [shotId, input] of Object.entries(inputAssetByShot)) if (input.keyframeAssetId && input.keyframePolicy !== "none") {
        const key = String(input.keyframeAssetId); shotsByKeyframeAsset.set(key, [...(shotsByKeyframeAsset.get(key) || []), shotId]);
    }
    const explicitAssets = plan.map((item, index) => ({ item, index, id: String(item.asset_id || item.id || "") })).filter(item => item.id);
    for (const [index, id] of Object.keys(director?.assets || {}).entries()) if (!explicitAssets.some(item => item.id === id)) explicitAssets.push({ item: { id, kind: "other" }, index: explicitAssets.length + index, id });
    explicitAssets.sort((a, b) => category(String(a.item.kind || a.item.role || "")) - category(String(b.item.kind || b.item.role || "")) || a.index - b.index || a.id.localeCompare(b.id));
    const createUnit = (id: string, area: ProductionLayoutUnit["area"], targets: string[], sceneId: string | undefined, preferred: Position, bounds: { width: number; height: number }, members: Member[]) => {
        const old = oldUnits.get(id);
        if (old && (old.area !== area || old.sceneId !== sceneId)) diagnostics.push({ code: "LAYOUT_UNIT_RECLASSIFIED", target: targets[0], message: "对象分区已变化；保留已编译布局" });
        const templatePositions = new Map(members.map(member => [member.nodeId, { ...member.position }]));
        const active = { id, area: old?.area || area, targets: [...new Set([...(old?.targets || []), ...targets])], ...(old?.sceneId || sceneId ? { sceneId: old?.sceneId || sceneId } : {}), bounds: old?.bounds || { position: preferred, size: bounds }, members };
        if (old?.status === "reserved") {
            active.bounds = old.bounds;
            for (const member of active.members) {
                const priorMember = old.members.find(candidate => candidate.nodeId === member.nodeId);
                if (priorMember && !nodeById.has(member.nodeId)) { member.position = priorMember.position; member.size = priorMember.size; }
            }
        }
        let repairedDetachedVideo = false;
        for (const member of active.members) {
            const actual = nodeById.get(member.nodeId);
            if (actual?.position) {
                const sceneBounds = member.role === "video" && active.sceneId ? sceneGeometry.get(active.sceneId) : undefined;
                const actualSize = { width: size(actual.width, member.size.width), height: size(actual.height, member.size.height) };
                const outsideScene = Boolean(sceneBounds && (
                    Number(actual.position.x) < sceneBounds.position.x
                    || Number(actual.position.y) < sceneBounds.position.y
                    || Number(actual.position.x) + actualSize.width > sceneBounds.position.x + sceneBounds.width
                    || Number(actual.position.y) + actualSize.height > sceneBounds.position.y + sceneBounds.height
                ));
                if (outsideScene) repairedDetachedVideo = true;
                else {
                    member.position = { x: Number(actual.position.x), y: Number(actual.position.y) };
                    member.size = actualSize;
                }
            }
        }
        if (repairedDetachedVideo) {
            const video = active.members.find(member => member.role === "video")!;
            active.bounds = { position: { ...video.position }, size: { ...video.size } };
        }
        const anchor = repairedDetachedVideo ? undefined : active.members.find(member => nodeById.has(member.nodeId));
        const priorAnchor = anchor && old?.members.find(member => member.nodeId === anchor.nodeId);
        const templateAnchor = anchor && templatePositions.get(anchor.nodeId);
        if (anchor && !old && templateAnchor) {
            active.bounds.position = { x: preferred.x + anchor.position.x - templateAnchor.x, y: preferred.y + anchor.position.y - templateAnchor.y };
            const right = Math.max(...active.members.map(member => member.position.x + member.size.width)), bottom = Math.max(...active.members.map(member => member.position.y + member.size.height));
            active.bounds.size = { width: Math.max(active.bounds.size.width, right - active.bounds.position.x), height: Math.max(active.bounds.size.height, bottom - active.bounds.position.y) };
        } else if (anchor && priorAnchor && old?.status === "materialized") {
            active.bounds.position = { x: old.bounds.position.x + anchor.position.x - priorAnchor.position.x, y: old.bounds.position.y + anchor.position.y - priorAnchor.position.y };
            const right = Math.max(...active.members.map(member => member.position.x + member.size.width)), bottom = Math.max(...active.members.map(member => member.position.y + member.size.height));
            active.bounds.size = { width: Math.max(old.bounds.size.width, right - active.bounds.position.x), height: Math.max(old.bounds.size.height, bottom - active.bounds.position.y) };
        }
        const anchored = active.members.map(member => ({ member, old: old?.members.find(item => item.nodeId === member.nodeId), template: templatePositions.get(member.nodeId) })).find(item => item.template && nodeById.has(item.member.nodeId));
        if (anchored) {
            const anchorBase = anchored.old?.position || anchored.template!;
            active.bounds.position = { x: active.bounds.position.x + anchored.member.position.x - anchorBase.x, y: active.bounds.position.y + anchored.member.position.y - anchorBase.y };
            const right = Math.max(...active.members.map(member => member.position.x + member.size.width)), bottom = Math.max(...active.members.map(member => member.position.y + member.size.height));
            active.bounds.size = { width: Math.max(active.bounds.size.width, right - active.bounds.position.x), height: Math.max(active.bounds.size.height, bottom - active.bounds.position.y) };
        }
        units.set(id, active); activeIds.add(id);
        return active;
    };

    const frameAssetIds = new Set(shotsByKeyframeAsset.keys());
    // 角色/场景/道具资产由制作实体节点承担，画布上一个实体只有一个节点（共享资产同样如此）。
    // 这类资产不再单独占用素材单元，`asset:<id>` 目标并入实体单元，避免同一主体出现第二个图片节点。
    const entities = director ? productionEntities(director.source, owner) : [];
    const entityAssetIds = new Map<string, string[]>();
    for (const { item, id } of explicitAssets) {
        const kind = String(item.kind || "");
        if (!["character", "scene", "prop"].includes(kind) || frameAssetIds.has(id)) continue;
        const key = `${kind}:${String(item.entity_id || item.id || item.asset_id || "")}`;
        if (!entities.some(entity => `${entity.kind}:${entity.entityId}` === key)) continue;
        entityAssetIds.set(key, [...(entityAssetIds.get(key) || []), id]);
    }
    const entityBackedAssetIds = new Set([...entityAssetIds.values()].flat());
    const standaloneAssets = explicitAssets.filter(item => !frameAssetIds.has(item.id) && !entityBackedAssetIds.has(item.id));
    const multiSceneFrames = explicitAssets.filter(item => frameAssetIds.has(item.id) && new Set((shotsByKeyframeAsset.get(item.id) || []).map(shotId => sceneByShot.get(shotId)).filter(Boolean)).size > 1).map(item => item.id);
    const assetOrder = [...new Set([...standaloneAssets.map(item => item.id), ...multiSceneFrames])];
    // Keep the first asset row below the fixed canvas toolbar and review actions.
    const assetAreaTop = 280;
    for (let index = 0; index < standaloneAssets.length; index++) {
        const { id, item } = standaloneAssets[index];
        const shared = String(item.canvas_scope || "") === "shared" || Boolean(item.sharedSource);
        const boundId = String(director?.assets[id]?.nodeId || ""), bound = boundId ? nodeById.get(boundId) : undefined;
        const sharedProjectionId = shared && owner.kind === "episode" ? productionSharedProjectionNodeId(owner.id, id) : "";
        const existingId = String(sharedProjectionId && bound?.metadata?.sharedAssetOrigin?.assetId !== id ? sharedProjectionId : boundId || sharedProjectionId || productionLayoutStableId("production-asset", owner.id, id));
        const slot = assetOrder.indexOf(id), cell = { x: slot % 3 * 720, y: assetAreaTop + Math.floor(slot / 3) * 840 };
        createUnit(`asset:${id}`, "asset", [`asset:${id}`], undefined, cell, { width: 620, height: 720 }, [{ role: "asset", nodeId: existingId, nodeType: "image", position: { x: cell.x + 140, y: cell.y + 80 }, size: { width: 340, height: 520 } }]);
    }

    let sceneY = assetAreaTop + Math.ceil(Math.max(1, assetOrder.length) / 3) * 840 + 180;
    const sceneFrameAssets = new Map<string, string[]>();
    for (const [assetId, shotIds] of shotsByKeyframeAsset) for (const shotId of shotIds) {
        const sceneId = sceneByShot.get(shotId); if (!sceneId) continue;
        sceneFrameAssets.set(sceneId, [...(sceneFrameAssets.get(sceneId) || []), shotId]);
    }
    const sceneGeometry = new Map<string, { position: Position; height: number; width: number; framesTopOffset: number; videoTopOffset: number; videoLeftOffset: number; videoNodeHeights: number[] }>();
    const leftColumnWidth = 760, columnGap = 120;
    for (const scene of scenes) {
        const sceneScripts = scriptByScene.get(scene.id) || [], frameShots = sceneFrameAssets.get(scene.id) || [];
        const legacyGroupId = productionLayoutStableId("production-scene", owner.id, scene.id), groupNode = nodeById.get(legacyGroupId), priorGroup = oldUnits.get(`scene:${scene.id}`);
        const groupPosition = groupNode?.position ? { x: Number(groupNode.position.x), y: Number(groupNode.position.y) } : priorGroup?.bounds.position || { x: 0, y: sceneY };
        const framesTopOffset = 70 + sceneScripts.length * 380 + (frameShots.length ? 40 : 0);
        const frameBottomOffset = frameShots.length ? framesTopOffset + frameShots.length * 1000 + 780 : framesTopOffset;
        const videoTopOffset = 70;
        const videoLeftOffset = 40 + leftColumnWidth + columnGap;
        const videoHeights = (videoNodesByScene.get(scene.id) || []).map(nodeId => {
            return videoSize(nodeId).height;
        });
        const videoStackHeight = videoHeights.reduce((total, videoHeight) => total + videoHeight, 0) + Math.max(0, videoHeights.length - 1) * 100;
        const leftHeight = Math.max(frameBottomOffset + 80, sceneScripts.length ? 70 + sceneScripts.length * 380 + 80 : 0);
        const rightHeight = videoHeights.length ? videoTopOffset + videoStackHeight + 80 : 0;
        const height = Math.max(900, leftHeight, rightHeight);
        const maxVideoWidth = Math.max(0, ...(videoNodesByScene.get(scene.id) || []).map(nodeId => videoSize(nodeId).width));
        const width = Math.max(2160, videoLeftOffset + maxVideoWidth + 40);
        const requiredGroupSize = { width: Math.max(width, size(groupNode?.width, width)), height: Math.max(height, size(groupNode?.height, height)) };
        sceneGeometry.set(scene.id, { position: groupPosition, height: requiredGroupSize.height, width: requiredGroupSize.width, framesTopOffset, videoTopOffset, videoLeftOffset, videoNodeHeights: videoHeights });
        // Keep a logical scene anchor in the plan for target lookup and stable
        // scene bounds. Scene groups are no longer materialized onto the canvas.
        const sceneUnit = createUnit(`scene:${scene.id}`, "scene", [`scene:${scene.id}`], scene.id, groupPosition, requiredGroupSize,
            [{ role: "scene", nodeId: productionLayoutStableId("production-scene-layout", owner.id, scene.id), nodeType: "layout-region", position: groupPosition, size: requiredGroupSize }]);
        sceneUnit.bounds.size = requiredGroupSize;
        for (let index = 0; index < sceneScripts.length; index++) {
            const script = sceneScripts[index], node = nodeById.get(script.id), preferred = { x: groupPosition.x + 40, y: groupPosition.y + 70 + index * 380 };
            createUnit(`script:${script.scriptId}`, "script", [`script:${script.scriptId}`], scene.id, node?.position || preferred,
                { width: size(node?.width, 560), height: size(node?.height, 320) }, [{ role: "script", nodeId: script.id, nodeType: "text", position: node?.position || preferred, size: { width: size(node?.width, 560), height: size(node?.height, 320) } }]);
        }
        for (let index = 0; index < frameShots.length; index++) {
            const shotId = frameShots[index], assetId = String(inputAssetByShot[shotId]?.keyframeAssetId), nodeId = String(production.keyframes[shotId]?.nodeId || director?.assets[assetId]?.nodeId || productionLayoutStableId("production-asset", owner.id, assetId));
            const cell = { x: groupPosition.x + 20, y: groupPosition.y + framesTopOffset + index * 1000 };
            const existing = nodeById.get(nodeId), sharedShots = shotsByKeyframeAsset.get(assetId) || [], multiScene = new Set(sharedShots.map(id => sceneByShot.get(id)).filter(Boolean)).size > 1;
            const assetIndex = assetOrder.indexOf(assetId), assetCell = { x: assetIndex % 3 * 720, y: assetAreaTop + Math.floor(assetIndex / 3) * 840 };
            const imagePosition = existing?.position || (multiScene ? { x: assetCell.x + 140, y: assetCell.y + 80 } : { x: cell.x + 140, y: cell.y });
            const imageUnit = createUnit(`keyframe-asset:${assetId}`, multiScene ? "asset" : "keyframe", [`asset:${assetId}`, ...sharedShots.map(id => `frame:${id}`)], multiScene ? undefined : scene.id,
                multiScene ? assetCell : { x: cell.x + 140, y: cell.y }, { width: multiScene ? 620 : 340, height: multiScene ? 720 : 520 },
                [{ role: "keyframe", nodeId, nodeType: "image", position: imagePosition, size: { width: size(existing?.width, 340), height: size(existing?.height, 520) } }]);
            const promptId = productionLayoutStableId("production-source", owner.id, shotId), oldPromptUnit = oldUnits.get(`frame-prompt:${shotId}`);
            const promptNode = nodeById.get(promptId), promptCell = { x: cell.x + 20, y: cell.y + 600 };
            const promptBounds = oldPromptUnit?.bounds || { position: promptCell, size: { width: 620, height: 220 } };
            const promptPosition = promptNode?.position || oldPromptUnit?.members[0]?.position || { x: promptCell.x + 120, y: promptCell.y };
            createUnit(`frame-prompt:${shotId}`, "prompt", [`frame-prompt:${shotId}`], scene.id, promptBounds.position, promptBounds.size,
                [{ role: "prompt", nodeId: promptId, nodeType: "config", position: promptPosition, size: { width: size(promptNode?.width, 340), height: size(promptNode?.height, 180) } }]);
            // One asset node may be a keyframe for multiple shots; its single physical slot is shared.
            if (!imageUnit.targets.includes(`frame:${shotId}`)) imageUnit.targets.push(`frame:${shotId}`);
        }
        sceneY += height + 120;
    }

    const videoNodeIds = [...new Set(videoGroups.map(item => item.nodeId))];
    for (let index = 0; index < videoNodeIds.length; index++) {
        const nodeId = videoNodeIds[index], existing = nodeById.get(nodeId), sceneId = videoNodeScene.get(nodeId);
        const geometry = sceneId ? sceneGeometry.get(sceneId) : undefined;
        const sceneVideoIds = sceneId ? videoNodesByScene.get(sceneId) || [] : [];
        const videoIndex = sceneVideoIds.indexOf(nodeId);
        const heightBefore = sceneVideoIds.slice(0, videoIndex).reduce((total, priorNodeId) => total + videoSize(priorNodeId).height + 100, 0);
        const preferred = geometry ? { x: geometry.position.x + geometry.videoLeftOffset, y: geometry.position.y + geometry.videoTopOffset + heightBefore } : { x: 0, y: sceneY + videoNodeIds.slice(0, index).reduce((total, priorNodeId) => total + videoSize(priorNodeId).height + 160, 0) };
        const position = existing?.position && geometry && Number(existing.position.x) >= geometry.position.x && Number(existing.position.y) >= geometry.position.y
            && Number(existing.position.x) + videoSize(nodeId).width <= geometry.position.x + geometry.width
            && Number(existing.position.y) + videoSize(nodeId).height <= geometry.position.y + geometry.height
            ? existing.position : preferred;
        const { width, height } = videoSize(nodeId);
        const targets = [...videoGroups.filter(item => item.nodeId === nodeId && item.group).map(item => `segment:${item.group!.id}`), ...(sceneId ? [`scene:${sceneId}`] : [])];
        createUnit(`video:${nodeId}`, "video", targets, sceneId, position, { width, height }, [{ role: "video", nodeId, nodeType: "minimax-h3:video", position, size: { width, height } }]);
    }

    for (const [index, entity] of entities.entries()) {
        const targets = entityAssetIds.get(`${entity.kind}:${entity.entityId}`) || [];
        const matches = new Set<string>();
        const add = (id: unknown) => {
            let node = nodeById.get(String(id || ""));
            if (!node || node.type !== entity.kind || node.metadata?.characterLookOf || node.metadata?.lookOf) return;
            // getCanvasProject attaches this marker only from the durable shared-identity
            // registry. Historical physical addresses are retained for pinned receipts,
            // but they are never a second live layout member.
            const alias = node.metadata?.sharedAssetHistoricalAlias;
            if (alias) {
                const canonical = owner.kind === "canvas" && owner.id === canvasId && alias.sourceProjectId === canvasId
                    ? nodeById.get(String(alias.sourceNodeId || "")) : undefined;
                if (!canonical || canonical.type !== entity.kind || canonical.metadata?.sharedAssetHistoricalAlias
                    || canonical.metadata?.characterLookOf || canonical.metadata?.lookOf)
                    throw new Error(`SHARED_SOURCE_CONFLICT: ${entity.kind}:${entity.entityId} 历史来源 ${node.id} 缺少当前权威节点`);
                node = canonical;
            }
            const binding = node.metadata?.productionEntity;
            if (binding && (binding.ownerKind !== owner.kind || binding.ownerId !== owner.id || binding.entityId !== entity.entityId || binding.kind !== entity.kind)) throw new Error("制作实体来源已绑定其他正式实体");
            matches.add(String(node.id));
        };
        for (const n of nodes) if (n.metadata?.productionEntity?.ownerKind === owner.kind && n.metadata.productionEntity.ownerId === owner.id && n.metadata.productionEntity.kind === entity.kind && n.metadata.productionEntity.entityId === entity.entityId) add(n.id);
        for (const id of targets) {
            const item=explicitAssets.find(a=>a.id===id)?.item, source=item?.sharedSource;
            if (source?.sourceProjectId === canvasId) add(source.sourceNodeId);
            const physical=director?.assets[id]?.nodeId;
            if (physical) add(physical);
            if (owner.kind==="canvas" && owner.id===canvasId) for(const n of nodes)
                if(n.metadata?.sharedLibraryAssetId===id && !n.metadata?.sharedAssetReference && !n.metadata?.sharedAssetOrigin) add(n.id);
        }
        // 共享资产画布可能同时保留权威库源节点（sharedLibraryAssetId + 真实媒体）和
        // 历史布局投影节点（productionLayoutUnitId/productionAssetId + 空 characterImages）。
        // 二者指向同一 canonical 资产时选权威库源；真正多来源冲突仍然拒绝。
        const candidates = [...matches].map(id => nodeById.get(id)!);
        // 权威库源由 sharedLibraryAssetId + 真实媒体标识；布局同步会给被选中的节点盖
        // productionLayoutUnitId/productionEntity，所以不能用「没有 layoutUnit」判断权威性。
        const canonical = candidates.filter(node => {
            const meta = node.metadata || {};
            return !meta.productionAssetId && !meta.sharedAssetReference && !meta.sharedAssetOrigin
                && targets.some(t => meta.sharedLibraryAssetId === t || meta.characterAssetId === t);
        });
        const layoutUnit = `entity:${entity.kind}:${entity.entityId}`;
        const projections = candidates.filter(node => !node.metadata?.sharedLibraryAssetId && (
            node.metadata?.productionLayoutUnitId === layoutUnit
            || (node.metadata?.productionAssetId && targets.includes(String(node.metadata.productionAssetId)))));
        const nodeId = matches.size === 0 ? entityNodeId(owner, entity.kind, entity.entityId)
            : matches.size === 1 ? [...matches][0]
            : canonical.length === 1 && canonical.length + projections.length === matches.size
                ? canonical[0].id
                : (() => { throw Object.assign(new Error(`制作实体存在冲突的正式来源，请选择共享来源；未改动原节点（${entity.kind}:${entity.entityId}；资产 ${targets.join(", ")}；节点 ${[...matches].join(", ")}）`),
                    { code: "SHARED_SOURCE_CONFLICT", details: { canvasId, kind: entity.kind, entityId: entity.entityId, assetIds: targets, nodeIds: [...matches] } }); })();
        const position = { x: -1260, y: 280 + index * 580 };
        const linkedAssetIds = targets;
        createUnit(`entity:${entity.kind}:${entity.entityId}`, "asset", [`entity:${entity.kind}:${entity.entityId}`,
            ...linkedAssetIds.map(assetId => `asset:${assetId}`)], undefined, position, { width: 460, height: 480 }, [{ role: "asset", nodeId, nodeType: entity.kind, position, size: { width: 460, height: 480 } }]);
    }

    // Old materialized nodes remain layout anchors even if their source object was later removed.
    for (const old of oldUnits.values()) if (!activeIds.has(old.id) && old.status === "materialized" && old.members.some(member => nodeById.has(member.nodeId))) {
        units.set(old.id, old); diagnostics.push({ code: "LAYOUT_ORPHAN_ANCHOR", target: old.targets[0], message: "既有节点已不在当前源稿，仍保留其布局锚点" });
    }

    const fixed = nodes.filter(node => node.position).map(node => ({ id: String(node.id), position: { x: Number(node.position.x), y: Number(node.position.y) }, width: size(node.width, 340), height: size(node.height, 260) }));
    const reservedMembers: Node[] = [];
    for (const candidate of units.values()) {
        if (candidate.members.length === 1 && candidate.members[0].role === "scene") continue;
        const old = oldUnits.get(candidate.id);
        if (old?.status === "materialized" || candidate.members.some(member => nodeById.has(member.nodeId))) {
            const anchors = candidate.members.map(member => ({ member, old: old?.members.find(item => item.nodeId === member.nodeId) })).filter(item => item.old && nodeById.has(item.member.nodeId));
            if (anchors.length) {
                const first = anchors[0], previousMember = first.old!;
                const dx = first.member.position.x - previousMember.position.x, dy = first.member.position.y - previousMember.position.y;
                const left = Math.min(...candidate.members.map(member => member.position.x)), top = Math.min(...candidate.members.map(member => member.position.y));
                const right = Math.max(...candidate.members.map(member => member.position.x + member.size.width)), bottom = Math.max(...candidate.members.map(member => member.position.y + member.size.height));
                candidate.bounds = old ? { position: { x: old.bounds.position.x + dx, y: old.bounds.position.y + dy }, size: { width: Math.max(old.bounds.size.width, right - left), height: Math.max(old.bounds.size.height, bottom - top) } }
                    : { position: { x: left, y: top }, size: { width: right - left, height: bottom - top } };
            }
            continue;
        }
        const physicalIds = new Set(candidate.members.map(member => member.nodeId));
        const sceneGroupIds = new Set(nodes.filter(node => node.metadata?.productionSceneId === candidate.sceneId).map(node => String(node.id)));
        const blockers = [...fixed.filter(node => !physicalIds.has(node.id) && !sceneGroupIds.has(node.id)), ...reservedMembers.filter(node => !physicalIds.has(String(node.id)) && !(candidate.sceneId && node.sceneId === candidate.sceneId && node.area === "scene"))];
        const preferred = old?.bounds.position || candidate.bounds.position;
        const relocated = productionNodePosition(blockers, preferred, candidate.bounds.size.width, candidate.bounds.size.height, 1);
        if (relocated.x !== preferred.x || relocated.y !== preferred.y) {
            candidate.bounds = { position: relocated, size: candidate.bounds.size };
            const dx = relocated.x - preferred.x, dy = relocated.y - preferred.y;
            candidate.members = candidate.members.map(member => ({ ...member, position: { x: member.position.x + dx, y: member.position.y + dy } }));
            if (old) diagnostics.push({ code: "LAYOUT_RESERVED_SLOT_OCCUPIED", target: candidate.targets[0], message: "预留位置被画布对象占用；只调整尚未创建的布局单元" });
        }
        reservedMembers.push(...candidate.members.map(member => ({ id: member.nodeId, position: member.position, width: member.size.width, height: member.size.height, area: candidate.area, sceneId: candidate.sceneId })));
    }

    for (const unit of units.values()) unit.status = unit.members.every(member => nodeById.has(member.nodeId)) ? "materialized" : "reserved";
    const planUnits = [...units.values()].sort((a, b) => a.id.localeCompare(b.id));
    const regions = [...new Set(planUnits.map(unit => unit.area))].map(area => {
        const selected = planUnits.filter(unit => unit.area === area), x = Math.min(...selected.map(unit => unit.bounds.position.x)), y = Math.min(...selected.map(unit => unit.bounds.position.y));
        const right = Math.max(...selected.map(unit => unit.bounds.position.x + unit.bounds.size.width)), bottom = Math.max(...selected.map(unit => unit.bounds.position.y + unit.bounds.size.height));
        return { id: area, area, bounds: { position: { x, y }, size: { width: right - x, height: bottom - y } } };
    });
    const structureHash = hash({ entities: productionEntities(director?.source || {}, owner).map(entity => [entity.kind, entity.entityId]), assets: explicitAssets.map(item => [item.id, item.item.kind || item.item.role || "other", item.item.canvas_scope || "", item.item.depends_on || []]), scripts: scripts.map(script => [script.sceneId, script.scriptId]), scenes: scenes.map(scene => [scene.id, scene.shotIds]), frames: Object.entries(inputAssetByShot).map(([id, input]) => [id, input.keyframeAssetId || "", input.keyframePolicy]), clips: production.clipGroups.map(group => [group.id, group.shotIds, group.nodeId || ""]) });
    const geometryHash = hash(fixed.map(node => [node.id, node.position, node.width, node.height]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    const body = { schemaVersion: 1, algorithmVersion: "production-layout-v2", canvasId, owner, structureHash, geometryHash, regions, units: planUnits, diagnostics };
    return productionLayoutPlanSchema.parse({ ...body, planHash: hash(body) });
}
