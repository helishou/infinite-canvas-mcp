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
import { REFERENCE_ROLES, stableReferenceId } from "@basketikun/canvas-agent/reference-contract";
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
};

export type DerivedSegmentReferenceBindings = {
    bindings: Rec[];
    referenceOrder: string[];
    legend: SegmentReferenceLegendEntry[];
    /** 超出 H3 9 张上限、缺 storageKey 等可观测告警，由调用方写 pipeline 日志。 */
    warnings: string[];
    /** shotId → 该镜在最终 legend 中的参考图编号（1 起），供 segment-writer 使用。 */
    referencesByShot: Record<string, number[]>;
};

type AssetDesc = { assetId: string; name: string; kind: string };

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

/**
 * asset_plan 的实体域 → asset 描述。
 * 主键是 entity_id；老数据缺 entity_id 时按 kind 找到对应 registry 的同名条目借 id；
 * 再兜底用确定性 id（stableReferenceId('asset', name|assetId)），保证映射稳定可复现。
 */
function buildEntityAssetMap(source: Rec) {
    const byEntity = new Map<string, AssetDesc>();
    const byAssetId = new Map<string, AssetDesc>();
    const byName = new Map<string, AssetDesc>();
    const registries: Record<string, Rec[]> = {
        character: rows(source?.character_registry),
        scene: rows(source?.scene_registry),
        subject: rows(source?.subject_registry),
    };
    const allRegistry = [...registries.character, ...registries.scene, ...registries.subject];

    for (const row of rows(source?.asset_plan)) {
        const assetId = textOf(row.id || row.asset_id);
        if (!assetId) continue;
        const name = textOf(row.asset_name || row.name);
        const kind = textOf(row.kind || row.asset_kind);
        const desc: AssetDesc = { assetId, name, kind };
        if (!byAssetId.has(assetId)) byAssetId.set(assetId, desc);
        if (name && !byName.has(name)) byName.set(name, desc);

        const entityId = textOf(row.entity_id);
        if (entityId) {
            if (!byEntity.has(entityId)) byEntity.set(entityId, desc);
        } else {
            const kindRegistry = registries[kind] || [];
            const reg = (name ? kindRegistry.find((item) => textOf(item.name) === name) : undefined)
                || (name ? allRegistry.find((item) => textOf(item.name) === name) : undefined);
            const key = textOf(reg?.id) || stableReferenceId("asset", name || assetId, 0);
            if (key && !byEntity.has(key)) byEntity.set(key, desc);
        }
        // 有些镜头直接拿 asset id 当 entity id 用，双向兜底不吃亏。
        if (!byEntity.has(assetId)) byEntity.set(assetId, desc);
    }

    const resolve = (entityId: string): AssetDesc | undefined => {
        const id = textOf(entityId);
        if (!id) return undefined;
        const direct = byEntity.get(id);
        if (direct) return direct;
        // 同一场次多次出现会写成 `entity-scene-x#6`（出现序号后缀），资产登记仍是基础 id；
        // 影策把同一 cast 的多次出现视为同一场景资产，这里剥掉 #N 后缀再解析一次。
        const canonical = id.replace(/#\d+$/, "");
        if (canonical !== id) {
            const base = byEntity.get(canonical);
            if (base) return base;
        }
        const reg = allRegistry.find((item) => textOf(item.id) === id || textOf(item.id) === canonical);
        if (reg) {
            const named = byName.get(textOf(reg.name));
            if (named) return named;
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
    // 资产 → 制作稿主体/图片绑定身份：源稿直投的绑定也带上 subjectId/sourceNodeId/pictureBindingId，
    // 制作台才能按段换造型（造型候选与 set_segment_subject_look 都靠这些身份），投影也才能建角色组。
    const entityByAsset = new Map<string, string>();
    for (const plan of rows(source?.asset_plan)) {
        const assetId = textOf(plan.id || plan.asset_id), entityId = textOf(plan.entity_id);
        if (assetId && entityId) entityByAsset.set(assetId, entityId);
    }
    const bindingByAsset = new Map<string, { subjectId: string; pictureBindingId: string; sourceNodeId: string }>();
    const subjectByEntity = new Map<string, Rec>();
    for (const subject of rows(source?.subject_registry)) {
        const subjectId = textOf(subject.id), entityId = textOf(recordOf(subject.entityRef).id);
        if (entityId) subjectByEntity.set(entityId, subject);
        for (const binding of rows(subject.pictureBindings)) {
            const assetId = textOf(binding.assetId);
            if (!assetId || !subjectId) continue;
            bindingByAsset.set(assetId, { subjectId, pictureBindingId: textOf(binding.id), sourceNodeId: textOf(recordOf(binding.sourceNode).nodeId) });
        }
    }
    // subjectId → 可选参考图资产：拆镜时登记的 subject_usages 只带主体 id，
    // 这里反查它登记过的图（优先 pictureBindings[0]，否则退回 entityRef 的资产计划项）。
    const assetBySubject = new Map<string, string>();
    for (const subject of rows(source?.subject_registry)) {
        const subjectId = textOf(subject.id);
        if (!subjectId) continue;
        const assetId = textOf(rows(subject.pictureBindings)[0]?.assetId) || textOf(recordOf(subject.entityRef).id);
        if (assetId) assetBySubject.set(subjectId, assetId);
    }
    const identityFor = (assetId: string) => {
        const direct = bindingByAsset.get(assetId);
        if (direct) return direct;
        const subject = subjectByEntity.get(entityByAsset.get(assetId) || "");
        const binding = subject ? rows(subject.pictureBindings)[0] : undefined;
        if (!subject || !binding) return undefined;
        return { subjectId: textOf(subject.id), pictureBindingId: textOf(binding.id), sourceNodeId: textOf(recordOf(binding.sourceNode).nodeId) };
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
        const authoritative = storageOverride?.get(assetId);
        if (authoritative) return authoritative;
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
        const text = [shot.visual, shot.title, shot.action, shot.imagePrompt,
            ...(Array.isArray(shot.dialogues) ? shot.dialogues.map((d: Rec) => [d.text, d.speaker].filter(Boolean).join(" ")) : []),
        ].filter(Boolean).join(" ");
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

    // 先按镜头收集三类 asset id，再按类别全局去重 → [sceneA, sceneB, char1, char2, prop]。
    const grouped: Array<{ shotId: string; byCategory: Record<(typeof CATEGORY_ORDER)[number], AssetDesc[]> }> = [];
    for (const rawShotId of (Array.isArray(shotIds) ? shotIds : []).map(String)) {
        const shot = shotById.get(rawShotId);
        if (!shot) continue;
        const byCategory: Record<(typeof CATEGORY_ORDER)[number], AssetDesc[]> = { scene: [], character: [], prop: [] };

        // 具体场景优先取 beat 级 sceneAssetId（由 shotInputs 透传）；场次级 scene_id 只能是章节占位时用它纠正。
        const sceneInputId = textOf(recordOf(shotInputs[rawShotId]).sceneAssetId);
        const sceneIdText = sceneInputId || textOf(shot.scene_id || shot.sceneId);
        const scene = resolve(sceneIdText)
            // 名字留痕兜底：ID 缺失时按 Hermes 原始场景名解析（资产晚登记场景）。
            || resolve(fallbackIds([textOf(shot.hermesSceneName)], refIndex.scenes)[0] || "")
            // 章节标题占位（白名单外）时按镜头文本里的场景资产名解析。
            || resolve(byText(shot, refIndex.scenes)[0] || "");
        if (scene) byCategory.scene.push(scene);

        const structuredCharacters = Array.isArray(shot.characters) && shot.characters.length
            ? shot.characters.map((value: unknown) => textOf((value as Rec)?.id || (value as Rec)?.character_id || value))
            : [];
        // characters 缺失时退回拆镜登记的 subject_usages（presentation 非 state_context 即可见主体）：
        // 实测第 4 集双婢镜头 characters 为空、usages 里却有 EP4-SUBJ-MAID-ENSEMBLE，
        // 只读 characters 会让整段派生为空并被 ref2va 出片门禁拦死。
        const usageCharacters = structuredCharacters.length ? [] : rows(shot.subject_usages)
            .filter((usage) => textOf(usage.presentation).toLowerCase() !== "state_context")
            .map((usage) => assetBySubject.get(textOf(usage.subjectId)) || "")
            .filter(Boolean);
        const characterIds = structuredCharacters.length
            ? structuredCharacters
            : (usageCharacters.length
                ? usageCharacters
                : (fallbackIds(shot.hermesCharacterNames, refIndex.characters).length
                    ? fallbackIds(shot.hermesCharacterNames, refIndex.characters)
                    : byText(shot, refIndex.characters)));
        for (const entityId of characterIds) {
            const character = resolve(entityId);
            if (character) byCategory.character.push(character);
        }

        const input = recordOf(shotInputs[rawShotId]);
        const structuredProps = Array.isArray(input.assetIds) && input.assetIds.length
            ? input.assetIds.map((value: unknown) => textOf(value)) : [];
        const propAssetIds = structuredProps.length
            ? structuredProps
            : (fallbackIds(shot.hermesPropNames, refIndex.props).length
                ? fallbackIds(shot.hermesPropNames, refIndex.props)
                : byText(shot, refIndex.props));
        for (const assetId of propAssetIds) {
            if (!assetId) continue;
            const desc = propDesc(assetId, byAssetId);
            if (desc) byCategory.prop.push(desc);
        }
        grouped.push({ shotId: rawShotId, byCategory });
    }

    // 场景图保底：整章只建一个剧本场次时，所有 shot.scene_id 都是章节标题，
    // resolve() 解析不到任何具体场景资产 → 全段没有场景图，ref2va 拿不到环境参考。
    // 此时回退到 asset_plan 中第一个有归档图的场景资产，保证每段至少有一张场景图。
    // 精准的环境级匹配属于后续优化；"绝不让场景图缺席"是这里必须守住的底线。
    const anyScene = grouped.some((group) => group.byCategory.scene.length > 0);
    if (!anyScene) {
        const sceneAssets = rows(source?.asset_plan).filter((row) =>
            textOf(row.kind || row.asset_kind).toLowerCase() === "scene"
            && keyOf(textOf(row.id || row.asset_id)));
        // 只有一个场景资产时它是唯一真值，沿用保底；多场景时绝不拿第一张图套所有段——
        // 那会把「整章一个占位 scene_id」变成全片同一张错误环境图。宁可暴露缺绑，等镜头级 sceneAssetId。
        if (sceneAssets.length === 1) {
            const row = sceneAssets[0];
            const assetId = textOf(row.id || row.asset_id);
            const fallbackScene = { assetId, name: textOf(row.asset_name || row.name) || assetId, kind: "scene" } as AssetDesc;
            for (const group of grouped) group.byCategory.scene.push(fallbackScene);
            warnings.push(`段 ${segmentId}: shot.scene_id 未解析到具体场景，已回退到默认场景图 ${fallbackScene.name}`);
        } else if (sceneAssets.length > 1) {
            warnings.push(`段 ${segmentId}: shot.scene_id 未解析到具体场景，已跳过场景参考；需在镜头上指定 sceneAssetId`);
        }
    }

    const ordered: AssetDesc[] = [];
    const seen = new Set<string>();
    const seenStorage = new Set<string>();
    const descriptor = new Map<string, AssetDesc>();
    // 归档前把「资产本体 id + 后缀哈希」的历史派生 id 归一到资产计划 id：
    // 画布绑定只认资产计划的稳定身份，否则补绑会不断追加幽灵行、审计同时报缺失与多余。
    const canonicalAssetId = (assetId: string): string => {
        if (byAssetId.has(assetId)) return assetId;
        const prefixed = [...byAssetId.keys()].filter(id => assetId.startsWith(`${id}-`));
        return prefixed.length === 1 && prefixed[0].length < assetId.length ? prefixed[0] : assetId;
    };
    for (const category of CATEGORY_ORDER) {
        for (const group of grouped) {
            for (const desc of group.byCategory[category]) {
                const assetId = canonicalAssetId(desc.assetId);
                if (!assetId || seen.has(assetId)) continue;
                const normalized = assetId === desc.assetId ? desc : { ...desc, assetId };
                // 同一张归档图可能被两个不同 asset 引用（典型：场景图保底补的 asset-plan 项 +
                // 投影阶段的真实场景资产，指向同一 storageKey）。按 storageKey 再去重一次，
                // 否则 H3 会收到两个编号都指向同一张图（实网 ep1 段1 的 <图1><图1>）。
                // 先用有 storageKey 的做键；没有 storageKey 的稍后由 withMedia 阶段剔除。
                const storageKey = keyOf(assetId);
                if (storageKey && seenStorage.has(storageKey)) continue;
                seen.add(assetId);
                if (storageKey) seenStorage.add(storageKey);
                ordered.push(normalized);
                descriptor.set(assetId, normalized);
            }
        }
    }

    // 没有归档图的资产不能提交给 H3：跳过并记告警，绝不抛错打断整条流水线。
    const withMedia = ordered.filter((desc) => {
        const storageKey = keyOf(desc.assetId);
        if (!storageKey) {
            warnings.push(`资产 ${desc.assetId} 没有 storageKey，段 ${segmentId} 跳过该参考图`);
            return false;
        }
        return true;
    });

    // includeMissing 只用于读时占位（段卡 chip + 未附图原因），不用于提交：提交仍只带 withMedia。
    let kept = includeMissing ? ordered : withMedia;
    if (kept.length > MAX_H3_REFERENCE_IMAGES) {
        warnings.push(`段 ${segmentId} 派生参考图 ${kept.length} 张，超过 H3 上限 ${MAX_H3_REFERENCE_IMAGES} 张，已截断`);
        kept = kept.slice(0, MAX_H3_REFERENCE_IMAGES);
    }

    const bindings: Rec[] = [];
    const legend: SegmentReferenceLegendEntry[] = [];
    for (let index = 0; index < kept.length; index += 1) {
        const desc = descriptor.get(kept[index].assetId) || kept[index];
        const bindingId = stableReferenceId("binding", `${segmentId}:${desc.assetId}`, 0);
        const role = roleForKind(desc.kind);
        const identity = identityFor(desc.assetId);
        bindings.push({
            id: bindingId,
            bindingId,
            assetId: desc.assetId,
            label: `<Picture ${index + 1}>`,
            role,
            tags: [],
            enabled: true,
            usage: "reference",
            mediaType: "image",
            storageKey: keyOf(desc.assetId),
            order: index,
            ...(identity?.subjectId ? { subjectId: identity.subjectId } : {}),
            ...(identity?.pictureBindingId ? { pictureBindingId: identity.pictureBindingId } : {}),
            ...(identity?.sourceNodeId ? { sourceNodeId: identity.sourceNodeId } : {}),
        });
        legend.push({ ordinal: index + 1, assetId: desc.assetId, name: desc.name || desc.assetId, kind: desc.kind, role });
    }

    const ordinalByAssetId = new Map(legend.map((entry) => [entry.assetId, entry.ordinal]));
    const referencesByShot: Record<string, number[]> = {};
    for (const group of grouped) {
        const ordinals: number[] = [];
        for (const category of CATEGORY_ORDER) {
            for (const desc of group.byCategory[category]) {
                const ordinal = ordinalByAssetId.get(desc.assetId);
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
    };
}

/** 中文「参考图N」→ H3 的 <Picture N>；越界编号剔除并返回告警。 */
export function alignPromptPictures(text: string, bindingCount: number): { text: string; warnings: string[] } {
    const warnings: string[] = [];
    const count = Math.max(0, Number(bindingCount) || 0);
    const out = String(text || "").replace(/@?参考图\s*(\d+)/g, (_match, digits: string) => {
        const ordinal = Number(digits);
        if (ordinal >= 1 && ordinal <= count) return `<Picture ${ordinal}>`;
        warnings.push(`提示词引用 参考图${digits} 超出本段 ${count} 张绑定，已剔除`);
        return "";
    });
    return { text: out, warnings };
}
