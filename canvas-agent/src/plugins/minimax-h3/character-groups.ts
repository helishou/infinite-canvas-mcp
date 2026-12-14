import { ReferenceCompilationError, stableReferenceId, type ReferenceBinding, type ReferenceRole } from "../../canvas/reference-contract.js";

type JsonRecord = Record<string, unknown>;

type CharacterGroupRequest = {
    selectedOutfitStorageKeys: string[];
    voiceEnabled?: boolean;
    subjectId?: string;
    existingGroup?: JsonRecord;
};

type BuiltCharacterGroup = {
    id: string;
    characterName: string;
    characterAssetId?: string;
    characterNodeId: string;
    subjectId: string;
    voice?: { url: string; name: string; description?: string; storageKey?: string; assetId?: string };
    outfits: Array<{ id: string; url: string; name: string; storageKey?: string; mimeType?: string; role: ReferenceRole; enabled: boolean; picturePurpose?: string[] }>;
    voiceEnabled: boolean;
};

export type CharacterGroupBuildResult = {
    group: BuiltCharacterGroup;
    refs: ReferenceBinding[];
    /** builder 只返回连接需求，绝不创建节点。 */
    ops: Array<{ type: "connect_nodes"; fromNodeId: string; toNodeId: string; role: "reference"; order: number }>;
};

function recordOf(value: unknown): JsonRecord {
    return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function stringOf(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
}

function sourceKey(image: JsonRecord) {
    return stringOf(image.storageKey) || stringOf(image.url);
}

function imageName(image: JsonRecord) {
    return stringOf(image.outfit) || stringOf(image.name) || "outfit";
}

const CHARACTER_IMAGE_ROLES: ReferenceRole[] = ["character_identity", "character_turnaround", "storyboard", "scene", "blocking", "keyframe", "motion_reference", "style", "palette", "prop", "other"];

function imageRole(image: JsonRecord): ReferenceRole {
    return CHARACTER_IMAGE_ROLES.includes(image.role as ReferenceRole) ? image.role as ReferenceRole : "character_turnaround";
}

function outfitId(nodeId: string, key: string) {
    return `outfit-${stableReferenceId("binding", `${nodeId}:outfit:${key}`)}`;
}

function groupId(nodeId: string) {
    return `character-group-${stableReferenceId("asset", nodeId)}`;
}

/**
 * 从已有画布 character 节点构造完整角色组。
 * 调用方只传本 Clip 的 selected keys；完整服装目录永远从 node.metadata.characterImages 读取。
 */
export function buildCharacterGroupFromExistingNode(node: JsonRecord, request: CharacterGroupRequest): CharacterGroupBuildResult {
    const nodeId = stringOf(node.id);
    if (!nodeId || String(node.type || "") !== "character") throw new ReferenceCompilationError([{ severity: "error", code: "character_node_required", message: `只能绑定已有 character 节点：${nodeId || "未知节点"}` }]);
    if (!request.selectedOutfitStorageKeys.length) throw new ReferenceCompilationError([{ severity: "error", code: "character_outfit_selection_required", message: "当前 Clip 至少选择一套角色服装" }]);

    const metadata = recordOf(node.metadata);
    const characterAssetId = stringOf(metadata.characterAssetId);
    if (!characterAssetId) throw new ReferenceCompilationError([{ severity: "error", code: "character_group_asset_missing", message: `character 节点 ${nodeId} 缺少正式 characterAssetId；先用 assets_upsert_batch 登记角色资产，再把返回的资产 ID 写回源角色节点` }]);
    const rawImages = Array.isArray(metadata.characterImages) ? metadata.characterImages : [];
    const images = rawImages.map(recordOf).map((image) => ({ image, key: sourceKey(image), url: stringOf(image.url) }));
    const invalidIndex = images.findIndex((item) => !item.key || !item.url);
    if (invalidIndex >= 0) throw new ReferenceCompilationError([{ severity: "error", code: "character_outfit_media_missing", message: `character 节点 ${nodeId} 的 characterImages[${invalidIndex}] 缺少可用的 storageKey/url；请补齐服装媒体目录后再绑定` }]);
    if (!images.length) throw new ReferenceCompilationError([{ severity: "error", code: "character_outfit_catalog_missing", message: `character 节点没有可用服装目录：${nodeId}` }]);
    const availableKeys = new Set(images.map((item) => item.key));
    const selectedKeys = new Set(request.selectedOutfitStorageKeys.map(String));
    const unknownKey = [...selectedKeys].find((key) => !availableKeys.has(key));
    if (unknownKey) throw new ReferenceCompilationError([{ severity: "error", code: "character_outfit_source_mismatch", message: `选择的服装不属于源角色节点：${unknownKey}` }]);

    const existingGroup = recordOf(request.existingGroup);
    const previousOutfits = Array.isArray(existingGroup.outfits) ? existingGroup.outfits.map(recordOf) : [];
    const previousByKey = new Map(previousOutfits.map((outfit) => [sourceKey(outfit), outfit]));
    const id = stringOf(existingGroup.id) || groupId(nodeId);
    const subjectId = stringOf(request.subjectId) || stringOf(existingGroup.subjectId) || nodeId;
    const outfits = images.map(({ image, key, url }) => {
        const previous = previousByKey.get(key);
        const id = stringOf(previous?.id) || outfitId(nodeId, key);
        return { id, url, name: imageName(image), storageKey: stringOf(image.storageKey) || undefined, mimeType: stringOf(image.mimeType) || undefined, role: imageRole(image), enabled: selectedKeys.has(key),
            ...(Array.isArray(previous?.picturePurpose) && previous.picturePurpose.length ? { picturePurpose: previous.picturePurpose.map(String) } : {}) };
    });
    const voiceUrl = stringOf(metadata.characterVoiceUrl);
    const voice = voiceUrl ? {
        url: voiceUrl,
        name: stringOf(metadata.characterVoiceName) || "声线",
        description: stringOf(metadata.characterVoiceDescription) || undefined,
        storageKey: stringOf(metadata.characterVoiceStorageKey) || undefined,
        assetId: stringOf(metadata.characterVoiceAssetId) || undefined,
    } : undefined;
    const characterName = stringOf(metadata.characterName) || stringOf(node.title) || "角色";
    const group: BuiltCharacterGroup = {
        id,
        characterName,
        characterAssetId,
        characterNodeId: nodeId,
        subjectId,
        voice,
        outfits,
        voiceEnabled: Boolean(voice) && (request.voiceEnabled ?? Boolean(existingGroup.voiceEnabled)),
    };
    const refs: ReferenceBinding[] = outfits.filter((outfit) => outfit.enabled).map((outfit, index) => ({
        id: stableReferenceId("binding", `${id}:${outfit.id}`, index),
        assetId: stableReferenceId("asset", `${nodeId}:${outfit.storageKey || outfit.url}`),
        label: `${characterName} · ${outfit.name}`,
        role: outfit.role,
        tags: ["character-group", outfit.role, ...(outfit.picturePurpose || [])],
        ...(outfit.picturePurpose?.length ? { picturePurpose: outfit.picturePurpose } : {}),
        enabled: true,
        usage: "reference",
        subjectId,
        mediaType: "image",
        url: outfit.url,
        storageKey: outfit.storageKey,
        mimeType: outfit.mimeType,
        sourceNodeId: nodeId,
        groupId: id,
        outfitId: outfit.id,
    }));
    if (group.voiceEnabled && voice) {
        refs.push({
            id: stableReferenceId("binding", `${id}:voice`),
            assetId: voice.assetId || stableReferenceId("asset", `${nodeId}:voice`),
            label: `${characterName} · ${voice.name}`,
            role: "character_voice",
            tags: ["character-group"],
            enabled: true,
            usage: "reference",
            subjectId,
            mediaType: "audio",
            url: voice.url,
            storageKey: voice.storageKey,
            sourceNodeId: nodeId,
            groupId: id,
        });
    }
    return { group, refs, ops: [] };
}

/**
 * 用造型绑定替换某角色在 Clip 中的普通派生参考绑定，复用原 <Picture N> 编号。
 *
 * 场景：共享角色（如蟒妻）有多个造型，某镜需要指定其中一套（大红嫁衣/巨蟒真身等）。
 * 直接改普通绑定的 storageKey 会被共享派生覆盖；正确做法是把造型写进正式字段
 * h3CharacterGroups，并让造型参考绑定占用原普通绑定的 <Picture N> 槽位，
 * 这样提示词正文的 <Subject N> in <Picture N> 无需改动。
 *
 * 输入 slot（被替换的普通绑定）必须无 groupId，避免把已派生造型再次替换。
 * 返回的 refs 中，恰好启用一套服装：其 label/id/order 复用 slot，保持编号稳定；
 * 其余服装不生成参考绑定（只在 group.outfits 里保留目录，enabled=false）。
 */
export function buildLookReplacementRefs(
    built: CharacterGroupBuildResult,
    slot: ReferenceBinding,
): ReferenceBinding[] {
    const enabledRefs = built.refs.filter((ref) => ref.mediaType === "image" && ref.enabled !== false);
    if (!enabledRefs.length) throw new ReferenceCompilationError([{ severity: "error", code: "character_look_not_selected", message: "造型替换要求至少选择一套服装" }]);
    const look = enabledRefs[0];
    const replaced: ReferenceBinding = {
        ...look,
        id: slot.id,
        label: slot.label.startsWith("<Picture") ? slot.label : look.label,
    };
    // 声线绑定不占用 Picture 编号，保持原样追加
    const others = built.refs.filter((ref) => ref.mediaType !== "image" || ref.enabled === false);
    return [replaced, ...others.filter((ref) => ref.mediaType === "audio")];
}
