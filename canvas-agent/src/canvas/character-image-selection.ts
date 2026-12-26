type Node = { id?: unknown; type?: unknown; title?: unknown; metadata?: unknown };
type Image = { storageKey?: unknown; url?: unknown; name?: unknown };
export type CharacterImageSelection = { imageKeys?: string[]; voiceEnabled?: boolean };
export type H3CharacterOutfitSource = { url: string; name: string; storageKey?: string; mimeType?: string; role?: string };
export type H3CharacterSource = {
    characterName: string;
    characterAssetId?: string;
    characterNodeId: string;
    characterPrimaryIndex?: number;
    outfits: H3CharacterOutfitSource[];
    voice?: { url: string; name: string; description?: string; storageKey?: string; assetId?: string };
};
type H3CharacterOutfit = H3CharacterOutfitSource & { id: string; enabled: boolean };
type H3CharacterGroup = {
    characterName: string;
    characterAssetId?: string;
    characterNodeId?: string;
    subjectId?: string;
    outfits: H3CharacterOutfit[];
    outfitEnabled?: boolean;
    voice?: H3CharacterSource["voice"];
    voiceEnabled: boolean;
};
const H3_IMAGE_ROLES = new Set(["character_identity", "character_turnaround", "storyboard", "scene", "blocking", "keyframe", "motion_reference", "style", "palette", "prop", "other"]);

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function imagesOf(metadata: Record<string, unknown>): Image[] {
    return Array.isArray(metadata.characterImages) ? metadata.characterImages.filter((image) => image && typeof image === "object" && !Array.isArray(image)) : [];
}

export function characterImageKey(image: Image, index: number): string {
    return String(image.storageKey || image.url || image.name || `image-${index}`);
}

function positiveChapter(value: unknown): number {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function clampLookIndex(index: number, length: number): number {
    const number = Number(index);
    if (!Number.isFinite(number)) return 0;
    return Math.min(Math.max(Math.trunc(number), 0), Math.max(length - 1, 0));
}

/**
 * 命中章节范围的最优造型下标；没有任何命中返回 -1（调用方应保持编译产物原样）。
 */
export function matchChapterLookIndex<T extends { fromChapter?: unknown; toChapter?: unknown }>(
    images: readonly T[],
    chapters: readonly number[],
): number {
    let first = 0;
    for (const chapter of chapters) {
        const number = positiveChapter(chapter);
        if (number && (first === 0 || number < first)) first = number;
    }
    if (!first || !images.length) return -1;
    let best = -1;
    let bestFrom = 0;
    let bestSpan = Number.MAX_SAFE_INTEGER;
    for (let index = 0; index < images.length; index += 1) {
        const image = images[index]!;
        const from = positiveChapter(image.fromChapter);
        const to = positiveChapter(image.toChapter);
        if (!from && !to) continue;
        if (from > first || (to && first > to)) continue;
        // Open-ended ranges count as infinite for the "narrower range wins" tie-break.
        const span = to ? to - Math.max(from, 1) : Number.MAX_SAFE_INTEGER;
        if (best < 0 || from > bestFrom || (from === bestFrom && span < bestSpan)) {
            best = index;
            bestFrom = from;
            bestSpan = span;
        }
    }
    return best;
}

/**
 * 影策 production.DefaultLook 的等价实现：按本剧集覆盖的原著章节序号（1 起）为角色挑默认造型。
 * 造型的 fromChapter/toChapter 来自 characterImages[]：0/缺失表示该端不限，两端都不限的造型
 * 不参与按章匹配。命中多套时取起点最晚（最近一次换装），起点相同取范围最窄；没有命中
 * （也没有章序号）时回退 primaryIndex。本函数纯读，不写画布、不发请求。
 */
export function selectChapterLookIndex<T extends { fromChapter?: unknown; toChapter?: unknown }>(
    images: readonly T[],
    chapters: readonly number[],
    primaryIndex: number,
): number {
    const matched = matchChapterLookIndex(images, chapters);
    return matched >= 0 ? matched : clampLookIndex(primaryIndex, images.length);
}

function primaryKey(metadata: Record<string, unknown>): string {
    const images = imagesOf(metadata);
    const value = Number(metadata.characterPrimaryIndex || 0);
    const index = Math.min(Math.max(Number.isFinite(value) ? Math.trunc(value) : 0, 0), Math.max(images.length - 1, 0));
    return images[index] ? characterImageKey(images[index], index) : "";
}

/** Missing selections follow the primary image; obsolete media keys recover to it. An explicit empty list disables images. */
export function resolveCharacterImageKeys(metadataValue: unknown, selectionValue?: unknown): string[] {
    const metadata = record(metadataValue);
    const selection = record(selectionValue);
    const primary = primaryKey(metadata);
    if (!Array.isArray(selection.imageKeys)) return primary ? [primary] : [];
    const available = new Set(imagesOf(metadata).map(characterImageKey));
    return [...new Set(selection.imageKeys.map(String).flatMap((key) => available.has(key) ? [key] : primary ? [primary] : []))];
}

/** Derive downstream edits in the same command as a character image/primary change, without modifying historical snapshots. */
export function characterReferenceUpdates(previous: Node, current: Node, nodes: Node[]) {
    if (previous.type !== "character" || current.type !== "character") return [];
    const before = record(previous.metadata);
    const after = record(current.metadata);
    const oldPrimary = primaryKey(before);
    const nextPrimary = primaryKey(after);
    if (JSON.stringify([imagesOf(before).map(characterImageKey), oldPrimary]) === JSON.stringify([imagesOf(after).map(characterImageKey), nextPrimary])) return [];
    const available = new Set(imagesOf(after).map(characterImageKey));
    const characterId = String(current.id || "");
    return nodes.flatMap((node) => {
        const references = record(record(node.metadata).characterReferences) as Record<string, CharacterImageSelection>;
        const selection = record(references[characterId]) as CharacterImageSelection;
        if (!Array.isArray(selection.imageKeys) || !selection.imageKeys.length) return [];
        const keys = [...new Set(selection.imageKeys.map(String).map((key) => {
            // An explicit media-key selection is independent from the character cover.
            // Recover only keys that disappeared from the source catalog.
            if (nextPrimary && !available.has(key)) return nextPrimary;
            return key;
        }))];
        if (JSON.stringify(keys) === JSON.stringify(selection.imageKeys)) return [];
        return [{ id: String(node.id), metadata: { characterReferences: { ...references, [characterId]: { ...selection, imageKeys: keys } } } }];
    });
}

/** Read the full costume catalog from the source character node, including disabled costumes. */
export function h3CharacterSourceFromNode(node: Node): H3CharacterSource | null {
    if (node.type !== "character" || !node.id) return null;
    const metadata = record(node.metadata);
    const outfits = imagesOf(metadata).flatMap((image) => {
        const media = record(image);
        const url = String(media.url || media.dataUrl || media.localUrl || "").trim();
        const storageKey = String(media.storageKey || record(media.assetRef).storageKey || "").trim();
        if (!url && !storageKey) return [];
        const role = String(media.role || "");
        return [{ url, name: String(media.outfit || media.name || "outfit"), storageKey: storageKey || undefined,
            mimeType: String(media.mimeType || "") || undefined, role: H3_IMAGE_ROLES.has(role) ? role : "character_turnaround" }];
    });
    const voiceUrl = String(metadata.characterVoiceUrl || "").trim();
    const rawPrimary = Number(metadata.characterPrimaryIndex || 0);
    return {
        characterName: String(metadata.characterName || node.title || "角色"),
        characterAssetId: String(metadata.characterAssetId || "") || undefined,
        characterNodeId: String(node.id),
        characterPrimaryIndex: Number.isFinite(rawPrimary) ? Math.min(Math.max(Math.trunc(rawPrimary), 0), Math.max(outfits.length - 1, 0)) : 0,
        outfits,
        voice: voiceUrl ? {
            url: voiceUrl,
            name: String(metadata.characterVoiceName || "声线"),
            description: String(metadata.characterVoiceDescription || "") || undefined,
            storageKey: String(metadata.characterVoiceStorageKey || "") || undefined,
            assetId: String(metadata.characterVoiceAssetId || "") || undefined,
        } : undefined,
    };
}

/** The source node scopes this exact media identity. Outfit titles and slot IDs are not media keys. */
export function h3OutfitMediaKey(outfit: { storageKey?: unknown; url?: unknown }) {
    return String(outfit.storageKey || "").trim() || String(outfit.url || "").trim();
}

function stableOutfitId(characterNodeId: string, key: string) {
    let hash = 2166136261;
    for (const char of `${characterNodeId}:outfit:${key}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return `outfit-${(hash >>> 0).toString(36)}`;
}

/** Keep Clip selection by media key; a same-length in-place replacement inherits its slot's selection and ID. */
export function syncH3CharacterGroupSource<T extends H3CharacterGroup>(existing: T, source: H3CharacterSource): T | null {
    if (existing.characterNodeId !== source.characterNodeId) return existing;
    if (!source.outfits.length && !source.voice) return null;
    const incomingKeys = new Set(source.outfits.map(h3OutfitMediaKey));
    const existingByKey = new Map(existing.outfits.map((outfit) => [h3OutfitMediaKey(outfit), outfit]));
    const usedIds = new Set<string>();
    const outfits = source.outfits.map((outfit, index) => {
        const key = h3OutfitMediaKey(outfit);
        let previous = existingByKey.get(key);
        if (previous && usedIds.has(previous.id)) previous = undefined;
        if (!previous && source.outfits.length === existing.outfits.length) {
            const slot = existing.outfits[index];
            if (slot && !incomingKeys.has(h3OutfitMediaKey(slot)) && !usedIds.has(slot.id)) previous = slot;
        }
        if (previous) usedIds.add(previous.id);
        return { ...outfit, id: previous?.id || stableOutfitId(source.characterNodeId, key), enabled: previous ? previous.enabled !== false : false };
    });
    if (existing.outfitEnabled !== false && existing.outfits.some((outfit) => outfit.enabled !== false) && outfits.length && !outfits.some((outfit) => outfit.enabled)) {
        const index = Math.min(Math.max(source.characterPrimaryIndex || 0, 0), outfits.length - 1);
        outfits[index] = { ...outfits[index], enabled: true };
    }
    // Existing enabled rows keep their relative submission order even when the
    // full source catalog is reordered to add a costume. Disabled entries consume no Picture slot.
    const priorOrder = new Map(existing.outfits.map((outfit, index) => [outfit.id, index]));
    const enabled = outfits.filter(outfit => outfit.enabled)
        .sort((left, right) => (priorOrder.get(left.id) ?? existing.outfits.length) - (priorOrder.get(right.id) ?? existing.outfits.length));
    let nextEnabled = 0;
    const next = {
        ...existing,
        characterName: source.characterName || existing.characterName,
        characterAssetId: source.characterAssetId || existing.characterAssetId,
        characterNodeId: source.characterNodeId,
        subjectId: existing.subjectId || source.characterNodeId,
        voice: source.voice,
        outfits: outfits.map(outfit => outfit.enabled ? enabled[nextEnabled++] : outfit),
        outfitEnabled: outfits.length > 0 && (existing.outfitEnabled ?? enabled.length > 0),
        voiceEnabled: source.voice ? (existing.voice ? existing.voiceEnabled : true) : false,
    } as T;
    return JSON.stringify(next) === JSON.stringify(existing) ? existing : next;
}
