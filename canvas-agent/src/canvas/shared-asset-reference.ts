/** Live library references always point to their canonical node in the shared asset canvas. */
export type SharedAssetSource = { dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string };
export type SharedAssetEdit = { base?: unknown; value?: unknown; deleted?: boolean };
export type SharedAssetReference = SharedAssetSource & { edits?: Record<string, SharedAssetEdit>; /** Production-selected refs write supported edits through to their canonical shared node. */ writeThrough?: boolean };
export type AssetNode = { id: string; type: string; title?: string; metadata?: Record<string, any>; [key: string]: any };

export const ENTITY_IMAGE_PROJECTION_FIELDS = ["content", "storageKey", "naturalWidth", "naturalHeight", "bytes", "mimeType"] as const;
const COMMON = [...ENTITY_IMAGE_PROJECTION_FIELDS, "durationMs"];
const FIELDS: Record<string, string[]> = {
    text: ["content"], image: COMMON, video: COMMON, audio: COMMON,
    // Entity image fields are canonical. Top-level content/storageKey/dimensions are derived covers.
    prop: ["propName", "propDescription", "propImage", "itemName", "itemDescription"],
    character: ["characterName", "characterEnglishName", "characterDescription", "characterImages", "characterPrimaryIndex", "characterAliases", "characterRole", "characterVoiceUrl", "characterVoiceName", "characterVoiceDescription", "characterVoiceStorageKey", "characterVoiceAssetId"],
    scene: ["sceneName", "sceneDescription", "sceneImage", "sceneColorCard", "sceneColorPalette", "sceneColorCardPrompt"],
};
export const sharedAssetFields = (type: string) => ["title", ...(FIELDS[type] || []).map(key => `metadata.${key}`)];
export const sameAssetValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function assetField(node: AssetNode, field: string): unknown { return field === "title" ? node.title : node.metadata?.[field.slice(9)]; }

type EntityMedia = Record<string, any>;
type MediaSource = "gallery" | "nested" | "preview" | "legacy" | "snapshot";

export function entityImageField(type: string) {
    return type === "character" ? "characterImages" : type === "scene" ? "sceneImage" : type === "prop" ? "propImage" : undefined;
}

const isImage = (image: unknown): image is EntityMedia => Boolean(image && typeof image === "object" && !Array.isArray(image));
const nestedField = {
    content: "url", storageKey: "storageKey", naturalWidth: "width", naturalHeight: "height", bytes: "bytes", mimeType: "mimeType",
} as const;

const fileFields = [...Object.values(nestedField), "content", "dataUrl", "naturalWidth", "naturalHeight", "sha256", "generationTaskId"];
const hasLocator = (image: EntityMedia) => Boolean(image.url || image.dataUrl || image.content || image.storageKey);

/** Older clients can still send a partial cover edit. Omitted fields are not edits. */
function editImage(previous: EntityMedia | undefined, patch: EntityMedia) {
    const image = { ...previous };
    if (patch.storageKey && patch.storageKey !== image.storageKey) {
        // Never pair the new identity with the previous file's URL, digest or measurements.
        for (const key of fileFields) delete image[key];
    }
    for (const key of ENTITY_IMAGE_PROJECTION_FIELDS) {
        if (!Object.hasOwn(patch, key)) continue;
        if (key === "content") { delete image.content; delete image.dataUrl; }
        if (key === "naturalWidth" || key === "naturalHeight") delete image[key];
        const value = patch[key];
        if (value === undefined || value === null) delete image[nestedField[key]];
        else image[nestedField[key]] = value;
    }
    return hasLocator(image) ? image : undefined;
}

/**
 * A missing owner in an old snapshot may be hydrated from a real media pointer.
 * An explicit empty gallery, a pending outfit or a removal must never fall through
 * to stale cover data. Only a top-level edit is allowed to write the other way.
 */
export function normalizeEntityPrimaryMedia<T extends EntityMedia>(type: string, value: T, source: MediaSource = "snapshot"): T {
    const field = entityImageField(type);
    if (!field) return value;
    const metadata: EntityMedia = { ...value };
    const legacy = source === "legacy" || source === "snapshot" && !Object.hasOwn(metadata, field);
    const character = type === "character";
    const images: EntityMedia[] = character && Array.isArray(metadata.characterImages)
        ? metadata.characterImages.filter(isImage) : [];
    const index = Number(metadata.characterPrimaryIndex);
    const primary = Number.isFinite(index) ? Math.max(0, Math.min(Math.trunc(index), images.length - 1)) : 0;
    let image = character ? images[primary] : isImage(metadata[field]) ? metadata[field] : undefined;
    const singleScene = type === "scene" && Array.isArray(metadata.sceneImages)
        && metadata.sceneImages.length === 1 && isImage(metadata.sceneImages[0]);
    if (source === "preview") {
        image = editImage(image, metadata);
    } else if (!image && legacy) {
        image = singleScene ? metadata.sceneImages[0] : editImage(undefined, metadata);
    }
    if (character) {
        if (image) images[primary] = image;
        else if (images.length && source === "preview") {
            // A legacy clear of one outfit must not erase or renumber sibling slots.
            const slot = { ...images[primary] };
            for (const key of fileFields) delete slot[key];
            images[primary] = slot;
        }
        metadata.characterImages = images;
        metadata.characterPrimaryIndex = primary;
    } else if (image) {
        metadata[field] = image;
    } else {
        delete metadata[field];
        if (singleScene) delete metadata.sceneImages;
    }
    // Empty outfit slots are valid authoring state, but are not cover images.
    if (image && !hasLocator(image)) image = undefined;
    for (const key of ENTITY_IMAGE_PROJECTION_FIELDS) {
        const projected = key === "content" && image ? String(image.url || image.dataUrl || image.content || "")
            : image?.[nestedField[key]] ?? image?.[key];
        if (projected === undefined || projected === null || (projected === "" && key !== "content")) delete metadata[key];
        else metadata[key] = projected;
    }
    return metadata as T;
}

export function normalizeCharacterPrimaryMedia<T extends EntityMedia>(value: T, source: "gallery" | "preview" | "legacy" = "gallery"): T {
    return normalizeEntityPrimaryMedia("character", value, source);
}

export function setAssetField(node: AssetNode, field: string, value: unknown) {
    const target = field === "title" ? node : (node.metadata ||= {});
    const key = field === "title" ? field : field.slice(9);
    if (value === undefined) delete target[key]; else target[key] = value;
}
export function resolveSharedAssetNode(node: AssetNode, source: AssetNode): AssetNode {
    const result = { ...node, metadata: { ...node.metadata } };
    const ref = node.metadata?.sharedAssetReference as SharedAssetReference;
    delete result.metadata.sharedAssetMissing;
    if (entityImageField(node.type)) for (const field of ENTITY_IMAGE_PROJECTION_FIELDS) delete result.metadata[field];
    if (node.type === "scene" && Array.isArray(result.metadata.sceneImages) && result.metadata.sceneImages.length === 1) delete result.metadata.sceneImages;
    if (node.type === "character") result.metadata.characterAssetId = ref.assetId;
    if (node.type === "scene") result.metadata.sceneAssetId = ref.assetId;
    if (node.type === "prop") result.metadata.productionAssetId = ref.assetId;
    for (const field of sharedAssetFields(node.type)) {
        const edit = ref?.writeThrough ? undefined : ref?.edits?.[field];
        setAssetField(result, field, edit ? edit.deleted ? undefined : edit.value : assetField(source, field));
    }
    const owner = entityImageField(node.type);
    if (owner) {
        let hasLegacyProjectionEdit = false;
        const ownerEdited = ref?.edits?.[`metadata.${owner}`] || node.type === "character" && ref?.edits?.["metadata.characterPrimaryIndex"];
        if (!ref?.writeThrough && !ownerEdited) for (const field of ENTITY_IMAGE_PROJECTION_FIELDS) {
            const edit = ref?.edits?.[`metadata.${field}`];
            if (!edit) continue;
            hasLegacyProjectionEdit = true;
            if (edit.deleted) result.metadata[field] = undefined;
            else if (Object.hasOwn(edit, "value")) result.metadata[field] = edit.value;
        }
        result.metadata = normalizeEntityPrimaryMedia(node.type, result.metadata, hasLegacyProjectionEdit ? "preview" : "nested");
    }
    return result;
}
/** Persist identity, local intent and view context; never persist source content in a reference. */
export function stripSharedAssetContent(node: AssetNode): AssetNode {
    if (!node.metadata?.sharedAssetReference) return node;
    const result = { ...node, metadata: { ...node.metadata } };
    if (entityImageField(node.type)) for (const field of ENTITY_IMAGE_PROJECTION_FIELDS) delete result.metadata[field];
    if (node.type === "scene" && Array.isArray(result.metadata.sceneImages) && result.metadata.sceneImages.length === 1) delete result.metadata.sceneImages;
    for (const field of sharedAssetFields(node.type)) setAssetField(result, field, undefined);
    return result;
}

export function libraryAssetNode(asset: { id: string; kind: string; title: string; data: Record<string, any> }): AssetNode {
    const d = asset.data as Record<string, any>;
    const metadata: Record<string, any> = { content: d.url || d.dataUrl || d.imageUrl || d.content || "", storageKey: d.storageKey, naturalWidth: d.width, naturalHeight: d.height, bytes: d.bytes, mimeType: d.mimeType, durationMs: d.durationMs };
    if (asset.kind === "character") Object.assign(metadata, { characterName: d.name || asset.title, characterAssetId: asset.id, characterEnglishName: d.englishName || "", characterDescription: d.description || "", ...(Array.isArray(d.images) ? { characterImages: d.images } : {}), characterPrimaryIndex: d.primaryIndex || 0, characterAliases: Array.isArray(d.aliases) ? d.aliases : [], characterRole: d.role || "", characterVoiceUrl: d.voice || "", characterVoiceName: d.voiceName || "", characterVoiceDescription: d.voiceDescription || "", characterVoiceStorageKey: d.voiceStorageKey || "", characterVoiceAssetId: d.voiceAssetId || "" });
    if (asset.kind === "scene") Object.assign(metadata, { sceneName: d.name || asset.title, sceneDescription: d.description || "", ...(Object.hasOwn(d, "image") ? { sceneImage: d.image } : {}), sceneColorCard: d.colorCard, sceneColorPalette: d.colorPalette, sceneColorCardPrompt: d.colorCardPrompt || "" });
    if (asset.kind === "prop") Object.assign(metadata, { propName: d.name || asset.title, propDescription: d.description || "", ...(Object.hasOwn(d, "image") ? { propImage: d.image } : {}) });
    const normalizedMetadata = normalizeEntityPrimaryMedia(asset.kind, metadata);
    return { id: `library-${asset.id}`, type: asset.kind, title: asset.title, metadata: normalizedMetadata };
}
