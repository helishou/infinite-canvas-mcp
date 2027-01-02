import { h3CharacterSourceFromNode, h3OutfitMediaKey, type H3CharacterOutfitSource } from "./character-image-selection.js";

export type CharacterGroupValidationIssue = {
    severity: "error" | "warning";
    code: string;
    message: string;
    groupId?: string;
    characterNodeId?: string;
    outfitKey?: string;
    bindingId?: string;
    path?: string;
};

type JsonRecord = Record<string, unknown>;

function recordOf(value: unknown): JsonRecord {
    return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function issue(code: string, message: string, extra: Partial<CharacterGroupValidationIssue> = {}): CharacterGroupValidationIssue {
    return { severity: "error", code, message, ...extra };
}

/**
 * Execution validates the Clip's authored selection, not the cached catalog's completeness.
 * Deliberately auditing a complete catalog is separate from deciding whether a Clip can run.
 */
export function validateH3CharacterGroups(project: JsonRecord, segment: JsonRecord,
    { requireCompleteCatalog = false }: { requireCompleteCatalog?: boolean } = {}): CharacterGroupValidationIssue[] {
    const groups = recordOf(segment.h3CharacterGroups);
    const nodes = Array.isArray(project.nodes) ? project.nodes.map(recordOf) : [];
    const nodeById = new Map(nodes.map((node) => [String(node.id || ""), node]));
    const issues: CharacterGroupValidationIssue[] = [];

    for (const [groupKey, rawGroup] of Object.entries(groups)) {
        const group = recordOf(rawGroup);
        const outfits = Array.isArray(group.outfits) ? group.outfits : [];
        // A formal Subject can use a non-character image as its stable identity
        // source. Older projections keep an inactive group-shaped display snapshot
        // for it. Never make that dormant snapshot a requirement for this Clip.
        const selectsImage = group.outfitEnabled !== false && outfits.some(raw => recordOf(raw).enabled !== false);
        const voice = recordOf(group.voice);
        const selectsVoice = group.voiceEnabled === true && Boolean(voice.storageKey || voice.url);
        if (!requireCompleteCatalog && !selectsImage && !selectsVoice) continue;
        const groupId = String(group.id || groupKey);
        const characterNodeId = String(group.characterNodeId || "").trim();
        const name = `角色组“${String(group.characterName || groupId)}”`;
        const groupPath = `h3CharacterGroups[${JSON.stringify(groupKey)}]`;
        const context = { groupId, characterNodeId };
        const sourceNode = nodeById.get(characterNodeId);
        if (!characterNodeId || !sourceNode) {
            issues.push(issue("character_group_source_missing", characterNodeId ? `${name}找不到源角色节点：${characterNodeId}` : `${name}没有 characterNodeId`,
                { ...context, path: `${groupPath}.characterNodeId` }));
            continue;
        }
        const source = h3CharacterSourceFromNode(sourceNode);
        if (!source) {
            issues.push(issue("character_group_source_not_character", `${name}的源节点不是 character：${characterNodeId}`, { ...context, path: `${groupPath}.characterNodeId` }));
            continue;
        }

        const groupAssetId = String(group.characterAssetId || "").trim();
        if (!groupAssetId) {
            issues.push(issue("character_group_asset_missing", `${name}没有 characterAssetId`, { ...context, path: `${groupPath}.characterAssetId` }));
        } else if (source.characterAssetId && groupAssetId !== source.characterAssetId.trim()) {
            issues.push(issue("character_group_asset_mismatch", `${name}的 characterAssetId 与源节点不一致`, { ...context, path: `${groupPath}.characterAssetId` }));
        }

        const sourceByKey = new Map<string, H3CharacterOutfitSource>();
        for (const image of source.outfits) sourceByKey.set(h3OutfitMediaKey(image), image);
        const outfitKeys = new Set<string>();
        const outfitIds = new Set<string>();
        for (const [index, rawOutfit] of outfits.entries()) {
            const outfit = recordOf(rawOutfit);
            const selected = group.outfitEnabled !== false && outfit.enabled !== false;
            if (!selected && !requireCompleteCatalog) continue;
            const path = `${groupPath}.outfits[${index}]`;
            const key = h3OutfitMediaKey(outfit);
            if (!key) {
                issues.push(issue("character_group_outfit_media_missing", `${name}的服装缺少 url/storageKey（${path}）`, { ...context, path }));
                continue;
            }
            const detail = { ...context, outfitKey: key, path };
            const id = String(outfit.id || "").trim();
            if (selected && (!id || outfitIds.has(id))) {
                issues.push(issue("character_group_outfit_id_invalid", `${name}启用的服装缺少唯一槽位 ID：${key}（${path}）`, { ...detail, path: `${path}.id` }));
            }
            if (selected) outfitIds.add(id);
            if (outfitKeys.has(key)) {
                issues.push(issue("character_group_outfit_duplicate", `${name}重复服装：${key}（${path}）`, detail));
            }
            outfitKeys.add(key);
            if (!String(outfit.url || "").trim()) {
                issues.push(issue("character_group_preview_url_missing", `${name}服装缺少预览 URL：${key}（${path}）`, { ...detail, path: `${path}.url` }));
            }

            if (!selected) continue;
            const sourceOutfit = sourceByKey.get(key);
            if (!sourceOutfit) {
                issues.push(issue("character_group_selected_outfit_missing",
                    `${name}已选服装 ${key} 不在源角色节点 ${characterNodeId} 的服装目录中（${path}）；请在本段重新选择服装或恢复原图。`, detail));
                continue;
            }
            if (String(outfit.role || "character_turnaround") !== sourceOutfit.role) {
                issues.push(issue("character_group_outfit_role_mismatch", `${name}的图片职责与源角色节点不一致：${key}（${path}）`, { ...detail, path: `${path}.role` }));
            }
        }
        if (requireCompleteCatalog) for (const key of sourceByKey.keys()) {
            if (!outfitKeys.has(key)) {
                issues.push(issue("character_group_outfit_missing", `${name}缺少源节点服装：${key}`, { ...context, outfitKey: key, path: `${groupPath}.outfits` }));
            }
        }
    }
    return issues;
}
