/**
 * 把 Hermes/Acheng 技能输出的结构化引用（名字）映射成正式制作稿的资产 ID。
 *
 * drama-05-board 技能给的是 characterNames / propNames / sceneName（显示名），
 * 而 chapter-storyboard 的 beats 需要 characterIds / propIds / sceneId（已登记 ID），
 * 参考图绑定、subject_usages、Picture N 全靠这些 ID。名字必须按白名单转 ID，
 * 不能把名字当 ID 传（下游按 entityRef/registry id 精确匹配，名字永远撞不上）。
 */
import type { ChapterBeat } from "@basketikun/canvas-agent/drama/chapter-storyboard";

const rows = (value: unknown): Array<Record<string, unknown>> =>
    Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) as Array<Record<string, unknown>> : [];
const text = (value: unknown): string => String(value ?? "").trim();

/** drama-05-board 的英文运镜枚举 → 制作台中文运镜词表（studio-detail-panel.tsx CAMERAS）。
 *  两边词表不一致：技能第 61 行要求「运镜词表原样字符串」，而面板是中文词表，
 *  不映射就会出现英文 Static Shot 塞进运镜字段、和下拉选项对不上。 */
const CAMERA_ZH: Record<string, string> = {
    "static shot": "固定",
    "push in": "推", "zoom in": "推", "truck right": "推",
    "pull out": "拉", "zoom out": "拉", "truck left": "拉",
    "pan left": "摇", "pan right": "摇", "tilt up": "摇", "tilt down": "摇",
    "tracking shot": "跟", "arc shot": "环绕",
    "pedestal up": "升降", "pedestal down": "升降",
    "shake slightly": "手持", "shake strongly": "手持", "pov": "手持",
};
/** 运镜词归一到制作台中文词表；已是中文或未知词原样保留（不臆造）。 */
export function normalizeHermesCamera(value: unknown): string {
    const raw = text(value);
    if (!raw) return "";
    return CAMERA_ZH[raw.toLowerCase()] || raw;
}

export type ReferenceIndex = {
    characters: Map<string, string>;
    props: Map<string, string>;
    scenes: Map<string, string>;
};

/** 从正式稿 source 建名字→ID 索引，别名也算；只认已登记资产。 */
export function buildReferenceIndex(source: Record<string, unknown>): ReferenceIndex {
    const characters = new Map<string, string>();
    const props = new Map<string, string>();
    const scenes = new Map<string, string>();
    // Explicit entity links reconcile the two registered ID domains. A
    // display name shared by unrelated entities is not identity evidence.
    const plans = rows(source.asset_plan);
    const linkedEntity = new Map(plans.flatMap(row => {
        const asset = text(row.asset_id ?? row.id), entity = text(row.entity_id);
        return asset && entity ? [[asset, entity] as const] : [];
    }));
    const ambiguous = new Map<Map<string, string>, Set<string>>();
    const put = (map: Map<string, string>, name: unknown, id: unknown) => {
        const n = text(name), raw = text(id);
        // Character/scene references use entity IDs; the canonical prop
        // contract (ChapterBeat.propIds -> shotInputs.assetIds) uses asset IDs.
        const key = map === props ? raw : linkedEntity.get(raw) || raw;
        if (!key) return;
        // Stable IDs remain valid even if their names are absent or ambiguous.
        map.set(key, key);
        if (raw !== key) map.set(raw, key);
        if (!n) return;
        const blocked = ambiguous.get(map) || new Set<string>();
        ambiguous.set(map, blocked);
        if (blocked.has(n)) return;
        if (map.has(n) && map.get(n) !== key) { blocked.add(n); map.delete(n); }
        else map.set(n, key);

    };
    for (const row of rows(source.character_registry)) {
        const id = text(row.id);
        put(characters, row.name ?? row.characterName, id);
        for (const alias of Array.isArray(row.aliases) ? row.aliases : Array.isArray(row.alias) ? row.alias : []) {
            put(characters, typeof alias === "object" ? (alias as Record<string, unknown>).name : alias, id);
        }
    }
    for (const row of rows(source.scene_registry)) put(scenes, row.name ?? row.scene_name, row.id);
    for (const row of [...rows(source.asset_cards), ...plans]) {
        const kind = text(row.asset_kind ?? row.kind).toLowerCase();
        const id = text(row.id ?? row.asset_id ?? row.entity_id);
        const name = row.asset_name ?? row.name ?? row.character_name;
        if (kind === "character") put(characters, name, id);
        else if (kind === "scene") put(scenes, name, id);
        else if (kind === "prop" || kind === "asset") {
            put(props, name, id);
            const entity = text(row.entity_id) || linkedEntity.get(id);
            // Permit a proven legacy entity ID as an alias, but do not
            // conflate distinct prop assets sharing an entity or label.
            if (entity && entity !== id) put(props, entity, id);
        }
    }
    // Script occurrence names are a last-resort locator; they must never
    // disambiguate or override a registered scene asset.
    for (const epScene of rows(source.script_scenes)) {
        const id = text(epScene.id), name = text(epScene.scene_name ?? epScene.title ?? epScene.name);
        if (!scenes.has(name) && !ambiguous.get(scenes)?.has(name)) put(scenes, name, id);
        const env = text(epScene.scene_id);
        if (!scenes.has(env) && !ambiguous.get(scenes)?.has(env)) put(scenes, env, id);
    }
    return { characters, props, scenes };
}

const names = (value: unknown): string[] =>
    (Array.isArray(value) ? value : []).map(item => text(item && typeof item === "object" ? (item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).label : item)).filter(Boolean);

/** 名字数组按白名单转 ID（保序去重，非法名字丢弃）；已是 ID 的原样保留（仍须在白名单值里）。 */
function toIds(values: unknown, index: Map<string, string>): string[] {
    const out: string[] = [];
    const knownIds = new Set(index.values());
    for (const name of names(values)) {
        const id = index.get(name) || (knownIds.has(name) ? name : "");
        if (id && !out.includes(id)) out.push(id);
    }
    return out;
}

/**
 * Hermes 镜头 → chapter-storyboard beat，补齐结构化引用。
 * nameFields 取技能常用字段名（characterNames/propNames/sceneName），也可用 *_ids 直传。
 */
/**
 * Hermes 原始名字留痕：即便当下 asset_plan 尚未登记、名字映射不到 ID，也把名字写进 shot。
 * 分镜 stage 早于 assets stage，写回那一刻索引可能为空；留痕让后续 prompts 阶段在资产齐全后
 * 用 parseHermesRefNames + buildReferenceIndex 兜底映射，避免引用被静默丢弃。
 */
export function hermesRefNameTraces(shot: Record<string, unknown>, index: ReferenceIndex): Pick<ChapterBeat, "hermesCharacterNames" | "hermesPropNames" | "hermesSceneName" | "hermesReferenceTraceMode"> {
    const traces: Pick<ChapterBeat, "hermesCharacterNames" | "hermesPropNames" | "hermesSceneName" | "hermesReferenceTraceMode"> = {};
    const characters = names(shot.characterIds ?? shot.character_ids ?? shot.characterNames ?? shot.characters).filter(name => !index.characters.has(name));
    const props = names(shot.propIds ?? shot.prop_ids ?? shot.propNames ?? shot.props).filter(name => !index.props.has(name));
    const scene = text(shot.sceneId ?? shot.scene_id ?? shot.sceneName ?? shot.scene_name);
    if (characters.length) traces.hermesCharacterNames = characters;
    if (props.length) traces.hermesPropNames = props;
    if (scene) traces.hermesSceneName = scene;
    if (characters.length || props.length) traces.hermesReferenceTraceMode = "unresolved";
    return traces;
}

/** 从 shot 的名字留痕按当前索引解析 ID（资产晚登记时的兜底）。 */
export function resolveHermesRefNames(shot: Record<string, unknown>, index: ReferenceIndex): { characterIds: string[]; propIds: string[]; sceneId: string } {
    return {
        characterIds: toIds(shot.hermesCharacterNames ?? [], index.characters),
        propIds: toIds(shot.hermesPropNames ?? [], index.props),
        sceneId: toIds([text(shot.hermesSceneName)], index.scenes)[0] || "",
    };
}

export function hermesShotToBeat(shot: Record<string, unknown>, index: ReferenceIndex, fallbackSeconds = 4): ChapterBeat {
    const characterIds = toIds(
        shot.characterIds ?? shot.character_ids ?? shot.characterNames ?? shot.characters,
        index.characters,
    );
    const propIds = toIds(
        shot.propIds ?? shot.prop_ids ?? shot.propNames ?? shot.props,
        index.props,
    );
    const sceneRef = text(shot.sceneId ?? shot.scene_id ?? shot.sceneName ?? shot.scene_name);
    const sceneId = index.scenes.get(sceneRef) || (index.scenes.has(sceneRef) ? sceneRef : "");
    // Hermes(Acheng) 对白格式是「角色名：“对白正文”」，说话人嵌在文本里并另给 voiceNames；
    // chapter-storyboard 要求 speaker && text 才落 shot.dialogues，不拆开就整条对白被丢弃。
    const rawDialogue = text(shot.dialogue);
    const voiceNames = names(shot.voiceNames);
    // 「角色名：'对白'」→ 拆出说话人；引号可能是中文弯引号、英文直引号或直角引号。
    const quoted = rawDialogue.match(/^([^：:]{1,20})[：:]\s*(.+)$/);
    // \u201C\u201D 是中英弯引号 “ ”，\uFF02 是全角引号 ＂
    const stripQuotes = (value: string) => value.trim().replace(/^[「『\u201C\u201D\uFF02'"]+|[」』\u201C\u201D\uFF02'"]+$/g, "").trim();
    const speaker = text(shot.speaker) || (quoted ? quoted[1].trim() : voiceNames[0]) || "";
    const dialogue = quoted ? stripQuotes(quoted[2]) : rawDialogue;
    const cast = shot.characterIds ?? shot.character_ids ?? shot.characterNames ?? shot.characters;
    // voiceNames lists speakers, not necessarily visible performers. Only
    // infer off-screen speech when the author explicitly supplied the cast.
    const explicitOffscreen = toIds(shot.offscreenCharacterIds ?? shot.offscreen_character_ids, index.characters);
    const castFullyResolved = Array.isArray(cast) && names(cast).every(name => index.characters.has(name));
    const voiceOnly = castFullyResolved ? toIds([...voiceNames, ...(speaker ? [speaker] : [])], index.characters) : [];
    const offscreenCharacterIds = [...new Set([...explicitOffscreen, ...voiceOnly])].filter(id => !characterIds.includes(id));
    const beat: ChapterBeat = {
        title: text(shot.title) || "镜头",
        visual: text(shot.visual || shot.framePrompt),
        seconds: Number(shot.durationSec) > 0 ? Number(shot.durationSec) : fallbackSeconds,
        // 运镜词透传并归一到制作台中文词表：否则 buildShotCamera 用画面描述首句兜底，
        // 且英文 Static Shot 会塞进运镜字段、和面板下拉选项对不上。
        ...(normalizeHermesCamera(shot.camera) ? { camera: normalizeHermesCamera(shot.camera) } : {}),
        ...(dialogue ? { dialogue } : {}),
        ...(speaker ? { speaker } : {}),
        ...(characterIds.length ? { characterIds } : {}),
        ...(offscreenCharacterIds.length ? { offscreenCharacterIds } : {}),
        ...hermesRefNameTraces(shot, index),
        ...(propIds.length ? { propIds } : {}),
        ...(sceneId ? { sceneId } : {}),
        ...(text(shot.size) ? { shotSize: text(shot.size) } : {}),
        ...(text(shot.action) ? { action: text(shot.action) } : {}),
        ...(text(shot.framePrompt) ? { imagePrompt: text(shot.framePrompt) } : {}),
        ...(text(shot.videoPrompt) ? { videoPrompt: text(shot.videoPrompt) } : {}),
        ...(text(shot.sourceQuote) ? { sourceQuote: text(shot.sourceQuote) } : {}),
    };
    return beat;
}
