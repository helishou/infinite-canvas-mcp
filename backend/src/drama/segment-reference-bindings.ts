/**
 * 段参考图绑定自动派生（纯函数，对齐影策 bindingsForSegment + H3 reference contract）。
 *
 * 上游拆镜（e40cccb1）已在 shot 上落 characters(entity id)、scene_id(environmentId)、
 * director.shotInputs[shot.id].assetIds(asset_cards.id)。本模块把这些结构化引用翻译成
 * H3 段真正消费的 referenceBindings / referenceOrder / legend：
 *   - entity 域（场景、角色）经 source.asset_plan.entity_id 映射到 asset id；
 *   - 道具的 assetIds 已是 asset id，直接取；
 *   - 媒体只从 director.assets[assetId].storageKey 取，空则跳过（不抛）；
 *   - 名字一律取 asset_plan[].asset_name（回退 row.name），绝不读 asset_cards[].name
 *     （实测普遍为 None）。
 *
 * 不写任何 DB / HTTP，只做数据派生，便于单测锁定顺序、去重与 id 稳定性。
 */
import { REFERENCE_ROLES, stableReferenceId, mapH3PromptOutsideDialogue, roleForPicturePurposes as sharedRoleForPicturePurposes } from "@basketikun/canvas-agent/reference-contract";
import { pictureBindingPurposes, resolveSubjectPictureBindingIds } from "@basketikun/canvas-agent/drama/production-contract";
import { buildReferenceIndex, type ReferenceIndex } from "./hermes-reference-map.js";

type Rec = Record<string, any>;
type Role = (typeof REFERENCE_ROLES)[number];

export type SegmentReferenceLegendEntry = {
    /** 1 起，对应 <Picture N>。 */
    ordinal: number;
    assetId: string;
    name: string;
    kind: string;
    role: Role;
    subjectId?: string;
    pictureBindingId?: string;
    picturePurpose?: string[];
};

export type DerivedSegmentReferenceBindings = {
    bindings: Rec[];
    referenceOrder: string[];
    legend: SegmentReferenceLegendEntry[];
    /** 所有引用均保留；超限与缺图可诊断，禁止静默截断。 */
    warnings: string[];
    /** shotId → 该镜在最终 legend 中的参考图编号（1 起），供 segment-writer 使用。 */
    referencesByShot: Record<string, number[]>;
    requiredImageCount: number;
    missingImageAssetIds: string[];
};

type PictureIdentity = { subjectId: string; pictureBindingId: string; sourceNodeId: string; picturePurpose?: string[]; declaredIdentity?: boolean };
type AssetDesc = { assetId: string; name: string; kind: string; picture?: PictureIdentity; pinnedResult?: string };

const MAX_H3_REFERENCE_IMAGES = 9;
const ROLE_BY_KIND: Record<string, Role> = {
    character: "character_identity",
    scene: "scene",
    prop: "prop",
};
const CATEGORY_ORDER = ["scene", "character", "prop"] as const;

function recordOf(value: unknown): Rec {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Rec : {};
}

function rows(value: unknown): Rec[] {
    return Array.isArray(value) ? value.map(recordOf) : [];
}

function textOf(value: unknown): string {
    return String(value ?? "").trim();
}

function roleForKind(kind: string): Role {
    return ROLE_BY_KIND[kind.toLowerCase()] || "other";
}

/** An explicit Picture purpose takes precedence over the generic entity kind.
 * Preserve the association with its formal owner separately from its image role. */
export function roleForPicturePurposes(kind: string, purposes: string[]): Role {
    return sharedRoleForPicturePurposes(purposes, roleForKind(kind));
}

const PICTURE_PURPOSE_NAMES: Record<string, string> = {
    identity: "身份/面容", body: "体型", clothing: "服装", wardrobe: "服装", environment: "环境", scene: "环境",
    motion: "动作", composition: "构图", prop: "道具", expression: "表情",
};

export function nameForPicturePurposes(name: string, purposes: string[], kind: string): string {
    if (!purposes.length || purposes.every(purpose => purpose === "identity" || purpose === "environment" || purpose === "scene" || purpose === "prop")) return name;
    const labels = [...new Set(purposes.map(purpose => PICTURE_PURPOSE_NAMES[purpose] || purpose))].join("、");
    if (!purposes.includes("identity") && kind === "character") return `${name}的${labels}参考（仅取${labels}，不取图中人物的身份或面容）`;
    return `${name}的${labels}参考`;
}

/**
 * asset_plan 的实体域 → asset 描述。
 * 主键是 entity_id；老数据缺 entity_id 时按 kind 找到对应 registry 的同名条目借 id；
 * 再兜底用确定性 id（stableReferenceId('asset', name|assetId)），保证映射稳定可复现。
 */
function buildEntityAssetMap(source: Rec) {
    const byEntity = new Map<string, AssetDesc>();
    const byAssetId = new Map<string, AssetDesc>();
    const ambiguous = new Set<string>();
    const register = (id: string, desc: AssetDesc) => {
        if (byEntity.has(id) && byEntity.get(id)?.assetId !== desc.assetId) ambiguous.add(id);
        else byEntity.set(id, desc);
    };
    const registries: Record<string, Rec[]> = {
        character: rows(source?.character_registry),
        scene: rows(source?.scene_registry),
        subject: rows(source?.subject_registry),
    };

    for (const row of rows(source?.asset_plan)) {
        const assetId = textOf(row.id || row.asset_id);
        if (!assetId) continue;
        const name = textOf(row.asset_name || row.name);
        const kind = textOf(row.kind || row.asset_kind);
        const desc: AssetDesc = { assetId, name, kind };
        if (!byAssetId.has(assetId)) byAssetId.set(assetId, desc);

        const entityId = textOf(row.entity_id);
        if (entityId) {
            register(entityId, desc);
        } else {
            const kindRegistry = registries[kind] || [];
            const matches = name ? kindRegistry.filter(item => textOf(item.name) === name) : [];
            const reg = matches.length === 1 ? matches[0] : undefined;
            const key = textOf(reg?.id) || stableReferenceId("asset", name || assetId, 0);
            if (key) register(key, desc);
        }
        // 有些镜头直接拿 asset id 当 entity id 用，双向兜底不吃亏。
        register(assetId, desc);
    }

    const resolve = (entityId: string): AssetDesc | undefined => {
        const id = textOf(entityId);
        if (!id) return undefined;
        if (ambiguous.has(id)) return undefined;
        const direct = byEntity.get(id);
        if (direct) return direct;
        // 同一场次多次出现会写成 `entity-scene-x#6`（出现序号后缀），资产登记仍是基础 id；
        // 影策把同一 cast 的多次出现视为同一场景资产，这里剥掉 #N 后缀再解析一次。
        const canonical = id.replace(/#\d+$/, "");
        if (canonical !== id) {
            if (ambiguous.has(canonical)) return undefined;
            const base = byEntity.get(canonical);
            if (base) return base;
        }
        return undefined;
    };

    return { resolve, byAssetId };
}

/** 直接 asset id → 描述；不在 asset_plan 的道具用 asset id 当名字、prop 当 kind。
 * 镜头里常出现「资产本体 id + 后缀哈希」的派生 id（重拆/跨集登记留下的），
 * 直接当新资产会在画布上生成一张没有媒体的幽灵绑定，还会让审计对同一张图同时报缺失与多余。
 * 这里按「唯一前缀命中」归一到资产计划 id；命中不了就返回 undefined，宁可不绑也不造假资产。 */
function propDesc(assetId: string, byAssetId: Map<string, AssetDesc>): AssetDesc | undefined {
    const direct = byAssetId.get(assetId);
    if (direct) return direct;
    const prefixed = [...byAssetId.keys()].filter(id => assetId.startsWith(`${id}-`));
    if (prefixed.length === 1) return byAssetId.get(prefixed[0]);
    return undefined;
}

/**
 * 按 shot_ids 顺序、[场景, 角色, 道具] 分类去重派生一段的参考绑定。
 * 顺序与去重规则对齐 scratch_ep2_resegment.ts 的 bindingsForSegment 样板。
 */
export function deriveSegmentReferenceBindings(
    source: Rec,
    director: Rec,
    segmentId: string,
    shotIds: string[],
    shots: Rec[],
    storageOverride?: Map<string, string>,
    /** 读时占位：图未归档也保留条目（storageKey 为空），供段卡显示「参考图N + 未附图原因」。 */
    includeMissing = false,
): DerivedSegmentReferenceBindings {
    const { resolve, byAssetId } = buildEntityAssetMap(source);
    const subjects = rows(source?.subject_registry);
    const subjectById = new Map(subjects.map(subject => [textOf(subject.id), subject]));
    const assetIdentities = new Map<string, PictureIdentity[]>();
    const identityOf = (subject: Rec, binding: Rec): PictureIdentity => ({
        subjectId: textOf(subject.id),
        pictureBindingId: textOf(binding.id),
        sourceNodeId: textOf(recordOf(binding.sourceNode).nodeId),
        // 角色造型（characterImages 的 selected_result）就是该造型的身份图；旧稿只写了 clothing，这里按实际用途读。
        picturePurpose: pictureBindingPurposes(binding),
        declaredIdentity: Array.isArray(binding.provides) && binding.provides.map(String).includes("identity"),
    });
    for (const subject of subjects) for (const binding of rows(subject.pictureBindings)) {
        const id = textOf(binding.assetId);
        if (!id || !subject.id || !binding.id) continue;
        const ownAsset = resolve(textOf(recordOf(subject.entityRef).id))?.assetId;
        const candidates = assetIdentities.get(id) || [];
        // A legacy asset-row lookup cannot establish ownership of a borrowed picture.
        if (ownAsset === id || !ownAsset && rows(subject.pictureBindings).length === 1) {
            candidates.push(identityOf(subject, binding));
            assetIdentities.set(id, candidates);
        }
    }
    const identityFor = (assetId: string) => {
        const candidates = assetIdentities.get(assetId) || [];
        if (candidates.length === 1) return candidates[0];
        // 造型绑定也算身份图，但它只是某一套造型；同资产同时挂着声明了 identity 的默认绑定时，以声明的为准。
        const declared = candidates.filter(candidate => candidate.declaredIdentity);
        if (declared.length === 1) return declared[0];
        const identity = candidates.filter(candidate => candidate.picturePurpose?.includes("identity"));
        return identity.length === 1 ? identity[0] : undefined;
    };
    const assets = recordOf(director?.assets);
    // director.assets 的键可能比 asset_plan 多/少一段共享前缀（实测第4集陆沉：
    // plan=SHARED_…_LUCHEN、缓存=SHARED_CHAR_…_LUCHEN）。按剥掉前缀后的实体键回查，
    // 命中唯一项才认，避免把同图不同实体或不同图同前缀误配。
    const entityKeyOf = (assetId: string) => assetId.replace(/^(?:SHARED_CHAR_|SHARED_|CHAR_)/, "");
    const cachedKeyOf = (assetId: string): string => {
        const direct = textOf(recordOf(assets[assetId]).storageKey);
        if (direct) return direct;
        const entityKey = entityKeyOf(assetId);
        if (!entityKey) return "";
        const matches = Object.entries(assets).filter(([key]) => entityKeyOf(key) === entityKey);
        return matches.length === 1 ? textOf(recordOf(matches[0][1]).storageKey) : "";
    };
    // 权威源：共享画布资产节点的真图 storageKey（override）；分集 director.assets 只是冗余缓存，
    // 可能与节点真值漂移（重拆/生图失败后尤其），只在 override 缺失时兜底。
    const keyOf = (assetId: string): string => {
        if (storageOverride?.has(assetId)) return storageOverride.get(assetId) || "";
        return cachedKeyOf(assetId);
    };
    const shotInputs = recordOf(director?.shotInputs);
    const shotById = new Map(rows(shots).map((shot) => [textOf(shot.id), shot]));
    // 兜底索引：分镜写回早于资产登记时，Hermes 名字映射不到 ID 被静默丢弃，只在 shot 留下
    // hermesCharacterNames/hermesPropNames/hermesSceneName。此刻 asset_plan 已齐全，按名字即时解析，
    // 让段绑定不再依赖分镜写回那一刻的资产就绪状态（治本，不只是给某集补数据）。
    const refIndex: ReferenceIndex = buildReferenceIndex(source);
    const fallbackNames = (value: unknown): string[] => Array.isArray(value) ? value.map((v) => textOf(v)).filter(Boolean) : [];
    const fallbackIds = (value: unknown, index: Map<string, string>): string[] => {
        const known = new Set(index.values());
        const out: string[] = [];
        for (const name of fallbackNames(value)) {
            const id = index.get(name) || (known.has(name) ? name : "");
            if (id && !out.includes(id)) out.push(id);
        }
        return out;
    };
    /**
     * 根治兜底：Hermes 拆镜常不写 character_ids/scene_id 结构化字段（实测整章 48/48 镜
     * characters 为空、scene_id 是章节标题占位），只把角色/场景名字写进 visual/dialogue。
     * 单靠 hermesCharacterNames 字段兜底永远命中不到。这里按已登记资产名/别名在镜头文本里
     * 做最长匹配解析，历史稿与新稿都不依赖上游把 ID 写对；名字不在白名单绝不猜。
     */
    const byText = (shot: Rec, index: Map<string, string>): string[] => {
        // Dialogue text/speaker cannot prove a person or a referenced prop
        // appears on screen. Only visual/action descriptions are legacy hints.
        const text = [shot.visual, shot.title, shot.action, shot.imagePrompt].filter(Boolean).join(" ");
        if (!text) return [];
        const out: string[] = [];
        // 长名优先，避免「女子」先命中把「红衣女子」吞掉。
        for (const name of [...index.keys()].sort((a, b) => b.length - a.length)) {
            if (name.length >= 2 && text.includes(name)) {
                const id = index.get(name);
                if (id && !out.includes(id)) out.push(id);
            }
        }
        return out;
    };
    const warnings: string[] = [];
    const resolveScene = (id: string): AssetDesc | undefined => {
        const asset = resolve(id);
        return asset?.kind.toLowerCase() === "scene" ? asset : undefined;
    };

    // 先按镜头收集三类 asset id，再按类别全局去重 → [sceneA, sceneB, char1, char2, prop]。
    const grouped: Array<{ shotId: string; formalScene: boolean; byCategory: Record<(typeof CATEGORY_ORDER)[number], AssetDesc[]> }> = [];
    for (const rawShotId of (Array.isArray(shotIds) ? shotIds : []).map(String)) {
        const shot = shotById.get(rawShotId);
        if (!shot) continue;
        const byCategory: Record<(typeof CATEGORY_ORDER)[number], AssetDesc[]> = { scene: [], character: [], prop: [] };

        // 具体场景优先取 beat 级 sceneAssetId（由 shotInputs 透传）；场次级 scene_id 只能是章节占位时用它纠正。
        const sceneInputId = textOf(recordOf(shotInputs[rawShotId]).sceneAssetId);
        const explicitAuthority = shot.referenceAuthority === "explicit";
        const scene = resolveScene(sceneInputId)
            // A stale or mis-typed override must not hide the shot's valid scene.
            || (!explicitAuthority || !sceneInputId ? resolveScene(textOf(shot.scene_id) || textOf(shot.sceneId)) : undefined)
            // Names are legacy fallbacks, not a replacement for a valid ID.
            || (!explicitAuthority ? resolveScene(fallbackIds([textOf(shot.hermesSceneName)], refIndex.scenes)[0] || "")
                || resolveScene(byText(shot, refIndex.scenes)[0] || "") : undefined);
        // Formal scene/prop usages own their Picture selection just as a
        // character usage does. Preserve legacy scene_id/assetIds only for
        // entities that do not have a formal usage in this Shot.
        const coveredProps = new Set<string>();
        let formalScene = false;
        for (const usage of rows(shot.subject_usages)) {
            const subject = subjectById.get(textOf(usage.subjectId));
            const entity = recordOf(subject?.entityRef);
            const kind = subject?.kind === "scene" || entity.kind === "scene" ? "scene"
                : subject?.kind === "prop" ? "prop" : undefined;
            if (!subject || !kind) continue;
            const pictures = rows(subject.pictureBindings);
            const explicit = usage.pictureBindingMode === "explicit" || (Array.isArray(usage.pictureBindingIds) && usage.pictureBindingIds.length > 0);
            // Initial storyboard registration may precede image-node creation.
            // Such legacy shells still derive the registered asset, unless the
            // author explicitly chose no Picture or marked the usage offscreen.
            if (!explicitAuthority && !explicit && !pictures.some(picture => picture.id && Array.isArray(picture.provides) && picture.provides.length)
                && usage.presentation !== "offscreen_voice" && (kind === "scene" || usage.presentation === "visible")) continue;
            if (kind === "scene") formalScene = true;
            else {
                const ownAsset = resolve(textOf(entity.id))?.assetId;
                if (ownAsset) coveredProps.add(ownAsset);
                for (const picture of rows(subject.pictureBindings)) {
                    const assetId = textOf(picture.assetId);
                    if (assetId) coveredProps.add(propDesc(assetId, byAssetId)?.assetId || assetId);
                }
            }
            const presentation = textOf(usage.presentation);
            // Scene state_context can carry the background environment image;
            // other offscreen subjects must not be resurrected as visible assets.
            if (presentation === "offscreen_voice" || presentation && presentation !== "visible"
                && !(presentation === "state_context" && (kind === "scene" || explicit))) continue;
            const resolved = resolveSubjectPictureBindingIds(subject, {
                ...usage, presentation: presentation || "visible",
            });
            for (const issue of resolved.issues) warnings.push(`镜头 ${rawShotId}: ${issue}`);
            for (const bindingId of resolved.bindingIds) {
                const binding = rows(subject.pictureBindings).find(row => textOf(row.id) === bindingId);
                const assetId = textOf(binding?.assetId);
                if (!binding || !assetId) continue;
                const selection = recordOf(binding.selection);
                const desc = resolve(assetId) || { assetId, name: textOf(recordOf(assets[assetId]).name) || assetId, kind };
                byCategory[kind].push({ ...desc, kind, picture: identityOf(subject, binding),
                    ...(selection.mode === "selected_result" ? { pinnedResult: textOf(selection.resultId) } : {}) });
            }
        }
        if (scene && !formalScene) byCategory.scene.push(scene);

        const structuredCharacters = Array.isArray(shot.characters) && shot.characters.length
            ? shot.characters.map((value: unknown) => textOf((value as Rec)?.id || (value as Rec)?.character_id || value))
            : [];
        // The Shot usage owns the selection; the old characters/name lists can
        // still fill unrelated legacy actors, but must not resurrect this subject's main image.
        const coveredCharacters = new Set<string>(Array.isArray(shot.offscreen_character_ids)
            ? shot.offscreen_character_ids.flatMap((id: unknown) => [textOf(id), resolve(textOf(id))?.assetId || ""]).filter(Boolean) : []);
        // Shot input assetIds historically mixed actors with props. The actor's
        // formal usage already owns these assets, including when it chooses no
        // image. The raw asset alone cannot independently select the lender.
        const usagePictureAssets = new Set<string>();
        let hasCharacterUsage = false;
        for (const usage of rows(shot.subject_usages)) {
            const subject = subjectById.get(textOf(usage.subjectId));
            const entity = recordOf(subject?.entityRef);
            if (!subject || (subject.kind !== "character" && entity.kind !== "character")) continue;
            hasCharacterUsage = true;
            const entityId = textOf(entity.id);
            coveredCharacters.add(entityId);
            const ownAsset = resolve(entityId)?.assetId;
            if (ownAsset) {
                coveredCharacters.add(ownAsset);
                usagePictureAssets.add(ownAsset);
            }
            const pictures = rows(subject.pictureBindings);
            for (const picture of pictures) {
                const assetId = textOf(picture.assetId);
                if (assetId) usagePictureAssets.add(propDesc(assetId, byAssetId)?.assetId || assetId);
            }
            const presentation = textOf(usage.presentation);
            if (presentation && presentation !== "visible") continue;
            const explicit = usage.pictureBindingMode === "explicit" || (Array.isArray(usage.pictureBindingIds) && usage.pictureBindingIds.length > 0);
            if (!explicitAuthority && !explicit && !pictures.some(picture => picture.id && Array.isArray(picture.provides) && picture.provides.length)) {
                // Old imported usages can name a character without a formal picture contract.
                const legacy = resolve(textOf(pictures[0]?.assetId) || entityId);
                if (legacy) byCategory.character.push(legacy);
                continue;
            }
            const resolved = resolveSubjectPictureBindingIds(subject, { ...usage, presentation: "visible" });
            for (const issue of resolved.issues) warnings.push(`镜头 ${rawShotId}: ${issue}`);
            for (const id of resolved.bindingIds) {
                const binding = pictures.find(picture => textOf(picture.id) === id);
                const assetId = textOf(binding?.assetId);
                if (!binding || !assetId) continue;
                const selection = recordOf(binding.selection);
                const desc = resolve(assetId) || { assetId, name: textOf(recordOf(assets[assetId]).name) || assetId, kind: "character" };
                byCategory.character.push({
                    ...desc, kind: "character", picture: identityOf(subject, binding),
                    ...(selection.mode === "selected_result" ? { pinnedResult: textOf(selection.resultId) } : {}),
                });
            }
        }
        const namedCharacters = fallbackIds(shot.hermesCharacterNames, refIndex.characters);
        // Known structured IDs and exact late-resolved Hermes labels may
        // coexist. Formal subject selections still own their image slots.
        const lateTrace = shot.hermesReferenceTraceMode === "unresolved";
        const characterIds = explicitAuthority || structuredCharacters.length || hasCharacterUsage
            ? [...new Set([...structuredCharacters, ...(lateTrace ? namedCharacters : [])])]
            : namedCharacters.length ? namedCharacters : byText(shot, refIndex.characters);
        for (const entityId of characterIds) {
            const character = resolve(entityId);
            if (character && !coveredCharacters.has(entityId) && !coveredCharacters.has(character.assetId)) byCategory.character.push(character);
        }

        const input = recordOf(shotInputs[rawShotId]);
        const structuredProps = Array.isArray(input.assetIds) && input.assetIds.length
            ? input.assetIds.map((value: unknown) => textOf(value)) : [];
        const namedProps = fallbackIds(shot.hermesPropNames, refIndex.props);
        const propAssetIds = explicitAuthority || structuredProps.length
            ? [...new Set([...structuredProps, ...(lateTrace ? namedProps : [])])]
            : namedProps.length ? namedProps : byText(shot, refIndex.props);
        for (const assetId of propAssetIds) {
            if (!assetId) continue;
            const resolvedProp = resolve(assetId);
            const desc = propDesc(assetId, byAssetId) || (resolvedProp?.kind === "prop" ? resolvedProp : undefined);
            if (desc && !coveredProps.has(desc.assetId) && !(formalScene && desc.kind === "scene") && !(desc.kind === "character" && (usagePictureAssets.has(desc.assetId)
                || coveredCharacters.has(desc.assetId) || coveredCharacters.has(assetId)))) byCategory.prop.push(desc);
        }
        grouped.push({ shotId: rawShotId, formalScene, byCategory });
    }

    // Count registered scenes, not available images. Archive readiness does not
    // make the only available image the correct scene in a multi-scene project.
    if (grouped.some(group => !group.formalScene) && !grouped.some(group => group.byCategory.scene.length > 0)) {
        const sceneAssets = [...byAssetId.values()].filter(asset => asset.kind.toLowerCase() === "scene");
        const fallbackScene = sceneAssets[0];
        if (sceneAssets.length === 1 && keyOf(fallbackScene.assetId)) {
            for (const group of grouped) if (!group.formalScene) group.byCategory.scene.push(fallbackScene);
            warnings.push(`段 ${segmentId}: shot.scene_id 未解析到具体场景，已回退到默认场景图 ${fallbackScene.name || fallbackScene.assetId}`);
        } else if (sceneAssets.length > 1) {
            warnings.push(`段 ${segmentId}: shot.scene_id 未解析到具体场景，已跳过场景参考；需在镜头上指定 sceneAssetId`);
        }
    }

    const ordered: Array<{ desc: AssetDesc; storageKey: string; identityKey: string }> = [];
    const seen = new Map<string, string>();
    const aliases = new Map<string, string>();
    const canonicalAssetId = (assetId: string): string => {
        if (byAssetId.has(assetId)) return assetId;
        const prefixed = [...byAssetId.keys()].filter(id => assetId.startsWith(`${id}-`));
        return prefixed.length === 1 ? prefixed[0] : assetId;
    };
    const stableKeyOf = (desc: AssetDesc): string => desc.picture
        ? JSON.stringify([desc.picture.subjectId, desc.picture.pictureBindingId])
        : canonicalAssetId(desc.assetId);
    const pictureKeyOf = (desc: AssetDesc): string => {
        const assetKey = keyOf(desc.assetId);
        if (desc.pinnedResult === undefined) return assetKey;
        // A pinned outfit must never fall back to a different asset cover.
        const key = desc.pinnedResult.split(":character-image:").at(-1) || "";
        return key && (key === assetKey || /^image:[^\s]+$/.test(key)) ? key : "";
    };
    for (const category of CATEGORY_ORDER) for (const group of grouped) for (const original of group.byCategory[category]) {
        const assetId = original.picture ? original.assetId : canonicalAssetId(original.assetId);
        const desc = assetId === original.assetId ? original : { ...original, assetId };
        const identityKey = stableKeyOf(desc);
        if (aliases.has(identityKey)) continue;
        const storageKey = pictureKeyOf(desc);
        // Actual image bytes are not identity evidence. Only an already canonical
        // asset or exact formal Picture identity may share an ordinal.
        const mediaKey = storageKey ? JSON.stringify([storageKey, desc.assetId, desc.picture?.subjectId, desc.picture?.pictureBindingId]) : "";
        const prior = mediaKey ? seen.get(mediaKey) : undefined;
        aliases.set(identityKey, prior ?? identityKey);
        if (prior) continue;
        if (mediaKey) seen.set(mediaKey, identityKey);
        if (!storageKey) warnings.push(`资产 ${desc.assetId} 没有 storageKey，段 ${segmentId} 跳过该参考图`);
        ordered.push({ desc, storageKey, identityKey });
    }
    const withMedia = ordered.filter(item => item.storageKey);

    // includeMissing 只用于读时占位（段卡 chip + 未附图原因），不用于提交：提交仍只带 withMedia。
    const kept = includeMissing ? ordered : withMedia;
    if (kept.length > MAX_H3_REFERENCE_IMAGES) {
        warnings.push(`段 ${segmentId} 派生参考图 ${kept.length} 张，超过 H3 上限 ${MAX_H3_REFERENCE_IMAGES} 张，需调整 Clip 边界或显式选择引用，全部保留`);
    }

    const bindings: Rec[] = [];
    const legend: SegmentReferenceLegendEntry[] = [];
    for (let index = 0; index < kept.length; index += 1) {
        const { desc, storageKey, identityKey } = kept[index];
        const bindingId = stableReferenceId("binding", `${segmentId}:${identityKey}`, 0);
        const identity = desc.picture ?? identityFor(desc.assetId);
        const purposes = identity?.picturePurpose || [];
        const role = roleForPicturePurposes(desc.kind, purposes);
        // The writer consumes the legend's display text, not the binding's
        // owner ID. Naming the source asset here casts the lender in the shot.
        const formalSubject = desc.picture ? subjectById.get(desc.picture.subjectId) : undefined;
        const ownerName = formalSubject ? textOf(formalSubject.name)
            || resolve(textOf(recordOf(formalSubject.entityRef).id))?.name || textOf(formalSubject.id) : "";
        const referenceName = ownerName
            ? nameForPicturePurposes(ownerName, purposes, desc.kind)
            : desc.name || desc.assetId;
        bindings.push({
            id: bindingId,
            bindingId,
            assetId: desc.assetId,
            ...(ownerName ? { name: referenceName } : {}),
            label: `<Picture ${index + 1}>`,
            role,
            tags: [],
            enabled: true,
            usage: "reference",
            mediaType: "image",
            storageKey,
            ...(desc.pinnedResult ? { resultSelectionPolicy: { mode: "selected_result", resultId: desc.pinnedResult } } : {}),
            order: index,
            ...(identity?.subjectId ? { subjectId: identity.subjectId } : {}),
            ...(identity?.pictureBindingId ? { pictureBindingId: identity.pictureBindingId } : {}),
            ...(identity?.sourceNodeId ? { sourceNodeId: identity.sourceNodeId } : {}),
            ...(identity?.picturePurpose?.length ? { picturePurpose: identity.picturePurpose } : {}),
        });
        legend.push({ ordinal: index + 1, assetId: desc.assetId, name: referenceName, kind: desc.kind, role,
            ...(identity?.subjectId ? { subjectId: identity.subjectId } : {}),
            ...(identity?.pictureBindingId ? { pictureBindingId: identity.pictureBindingId } : {}),
            ...(purposes.length ? { picturePurpose: purposes } : {}) });
    }

    const ordinalByIdentity = new Map(kept.map((item, index) => [item.identityKey, index + 1]));
    const referencesByShot: Record<string, number[]> = {};
    for (const group of grouped) {
        const ordinals: number[] = [];
        for (const category of CATEGORY_ORDER) {
            for (const desc of group.byCategory[category]) {
                const ordinal = ordinalByIdentity.get(aliases.get(stableKeyOf(desc)) || "");
                if (ordinal !== undefined && !ordinals.includes(ordinal)) ordinals.push(ordinal);
            }
        }
        if (ordinals.length) referencesByShot[group.shotId] = ordinals.sort((a, b) => a - b);
    }

    return {
        bindings,
        referenceOrder: bindings.map((binding) => String(binding.id)),
        legend,
        warnings,
        referencesByShot,
        requiredImageCount: ordered.length,
        missingImageAssetIds: [...new Set(ordered.filter(item => !item.storageKey).map(item => item.desc.assetId))],
    };
}

/** 中文「参考图N」→ H3 的 <Picture N>；越界编号剔除并返回告警。 */
export function alignPromptPictures(text: string, bindingCount: number): { text: string; warnings: string[] } {
    const warnings: string[] = [];
    const count = Math.max(0, Number(bindingCount) || 0);
    const out = mapH3PromptOutsideDialogue(String(text || ""), part => part.replace(/@?参考图\s*(\d+)/g, (_match, digits: string) => {
        const ordinal = Number(digits);
        if (ordinal >= 1 && ordinal <= count) return `<Picture ${ordinal}>`;
        warnings.push(`提示词引用 参考图${digits} 超出本段 ${count} 张绑定，已剔除`);
        return "";
    }));
    return { text: out, warnings };
}
