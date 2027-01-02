/**
 * 剧本 → 设定提取（纯函数，不发起模型调用）。
 *
 * 对齐影策 script 阶段 `cast[]` 产物（production/prompts.go:311-315）：
 * 影策在一次剧本 LLM 调用里同时产出镜头表 + 新设定 cast（角色/道具/场景/造型的
 * appearance/voice），由 applyScriptShots 即时建档。本地改编只出分场文本、拆镜草案
 * 只有 speaker/scene，没有结构化外貌，所以资产库空、视频无参考图。
 *
 * 本模块的职责：把「分场文本 / 拆镜草案」包成一次文本调用能吃的 prompt，让模型回
 * {characters,props,scenes}（每个带可直接生图的外貌描述），再把回包容错解析成可建档的
 * 设定列表。调用方拿到结果后用 createManualDirectorAsset 写 create_manual_director_asset op。
 */
import type { AssetKind } from "./asset-kind.js";

export type ExtractedAsset = {
    kind: AssetKind;
    name: string;
    /** 可直接用于生图的外貌/外观描述。 */
    appearance: string;
    /** 角色声线（可选）。 */
    voice?: string;
    /** 影策 definition.aliases：同一人物在剧本里的其它称呼，归一后归到本卡不另建。 */
    aliases?: string[];
    /** 影策 BibleCharacter.role：主角/反派/配角，按剧情重要性划分。 */
    role?: string;
};

export type AssetExtractPromptInput = {
    chapterTitle: string;
    /** 分场文本（episode.synopsis，形如「场N｜内景·地点｜日夜｜人物｜事件」）。 */
    synopsis: string;
    /** 拆镜草案里出现的说话人（兜底线索）。 */
    speakers?: string[];
    /** 拆镜草案里出现的场景名（兜底线索）。 */
    scenes?: string[];
    /** 已有分镜明示的待补道具。 */
    props?: string[];
    /** 已建档的设定名，要求模型不要重复产出。 */
    existingNames?: string[];
};

export function buildAssetExtractPrompt(input: AssetExtractPromptInput) {
    const existing = (input.existingNames || []).filter(Boolean);
    const speakerHint = (input.speakers || []).filter(Boolean);
    const sceneHint = (input.scenes || []).filter(Boolean);
    const propHint = (input.props || []).filter(Boolean);
    const system = [
        "你是短剧美术设定提取师。从给定分场剧本里提取需要制作参考图的角色、道具、场景。",
        "只输出一个 JSON 对象，不要解释、不要 Markdown 围栏。",
        "JSON 结构：",
        '{"characters":[{"name":"角色名（剧中最常用称呼）","aliases":["同一人物的其它称呼","如伪装态称呼"],"role":"主角/反派/配角（按剧情重要性判定）","appearance":"可直接用于生图的外貌描述：年龄、体态、五官、发型、服装、标志物","voice":"声线描述（可空）"}],"props":[{"name":"道具名","appearance":"可直接用于生图的外观描述"}],"scenes":[{"name":"场景名","appearance":"可直接用于生图的环境描述：地点、建筑、陈设、光线"}]}',
        "硬性要求：",
        "1. 只提取剧本里实际出镜、且需要稳定视觉形象的实体；纯旁白、只有画外发声且从不出镜的人物、纯概念不提取。",
        "2. appearance 必须具体可视（可据此生图），不要写「见原文」「同上」「略」。",
        "3. 同一人物可能有多个称呼（如本名/伪装名/身份称呼），必须合并为一个角色：name 用最常用称呼，其余称呼全部写进 aliases；不要把同一人拆成多个角色。",
        "4. 每个角色必须给 role：推动主线、戏份最重的是「主角」；与主角对立、制造冲突的是「反派」；其余是「配角」。角色按重要性排序，主角排在最前。",
        ...(existing.length ? [`5. 以下设定已建档，不要重复产出：${existing.join("、")}。`] : []),
        ...(speakerHint.length ? [`本集说话人线索：${speakerHint.join("、")}。`] : []),
        ...(sceneHint.length ? [`本集场景线索：${sceneHint.join("、")}。`] : []),
        ...(propHint.length ? [`本集道具线索：${propHint.join("、")}。`] : []),
    ].join("\n");
    const user = [
        `分集标题：${input.chapterTitle}`,
        "分场剧本：",
        input.synopsis,
    ].join("\n");
    return { system, user };
}

/** 从模型回包里取出 JSON：容忍 ```json 围栏与前后闲聊。 */
function extractJson(text: string): unknown {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1] : text;
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("回包里没有 JSON 对象");
    return JSON.parse(body.slice(start, end + 1));
}

const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const str = (v: unknown): string => typeof v === "string" ? v.trim() : "";
/** 影策 normalizeCharacterName 同款归一：小写、去「角色：」前缀、去空格与 ·•・._- 分隔。 */
export function normalizeAssetName(value?: string): string {
    return (value || "").toLocaleLowerCase("zh-CN").replace(/^角色[：:]\s*/, "").replace(/[\s·•・._-]+/g, "").trim();
}

/**
 * 解析模型回包为设定列表；去重（同名同类型只留一个）、过滤空 appearance。
 * 默认要求至少一条。用户主动提取可接受明确的三个空数组，但不能把损坏回包算作空结果。
 */
export function parseAssetExtract(text: string, options?: { allowEmpty?: boolean }): ExtractedAsset[] {
    const json = extractJson(text) as Record<string, unknown>;
    const out: ExtractedAsset[] = [];
    const seen = new Set<string>();
    const push = (kind: AssetKind, items: unknown[]) => {
        for (const item of items) {
            const row = (item || {}) as Record<string, unknown>;
            const name = str(row.name);
            const appearance = str(row.appearance) || str(row.description);
            if (!name || !appearance) continue;
            const aliases = kind === "character"
                ? arr(row.aliases).map(str).filter(Boolean)
                : [];
            // 影策 identityKeys：角色本体名 + 所有别名归一后任一命中 seen 即视为同一人，跳过重复卡。
            const identityKeys = kind === "character"
                ? [normalizeAssetName(name), ...aliases.map(normalizeAssetName)].filter(Boolean)
                : [`${kind}:${name}`];
            if (!identityKeys.length || identityKeys.some(key => seen.has(key))) continue;
            identityKeys.forEach(key => seen.add(key));
            const voice = str(row.voice) || str(row.voice_description);
            // 影策 BibleCharacter.role：模型可能给「男主角」「反派角色」等变体，归一到三分类。
            const rawRole = str(row.role);
            const role = kind === "character"
                ? (/主角/.test(rawRole) ? "主角" : /反派|反角|坏人|敌/.test(rawRole) ? "反派" : "配角")
                : undefined;
            out.push({ kind, name, appearance, ...(voice ? { voice } : {}), ...(aliases.length ? { aliases: Array.from(new Set(aliases.filter(a => normalizeAssetName(a) !== normalizeAssetName(name)))) } : {}), ...(role ? { role } : {}) });
        }
    };
    push("character", arr(json.characters));
    push("prop", arr(json.props));
    push("scene", arr(json.scenes));
    const explicitlyEmpty = options?.allowEmpty && [json.characters, json.props, json.scenes]
        .every(items => Array.isArray(items) && items.length === 0);
    if (!out.length && !explicitlyEmpty) throw new Error("模型未返回有效的设定清单");
    return out;
}

/**
 * 规则兜底：模型不可用/回包不可解析时，从说话人+场景线索建最小设定。
 * 保真度低（外貌只能写占位），但能让资产库立起来，用户可在资产页补全后生成参考图。
 */
export function fallbackAssetExtract(input: AssetExtractPromptInput): ExtractedAsset[] {
    const out: ExtractedAsset[] = [];
    const seen = new Set<string>();
    for (const name of (input.speakers || []).filter(Boolean)) {
        const key = `character:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ kind: "character", name, appearance: `角色「${name}」：外貌待补充，请在资产页补全后生成参考图。` });
    }
    for (const name of (input.scenes || []).filter(Boolean)) {
        const key = `scene:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ kind: "scene", name, appearance: `场景「${name}」：环境外观待补充，请在资产页补全后生成参考图。` });
    }
    return out;
}

/** Catalog entries are identity evidence, never a display-name lookup key. */
export type SharedAssetExtractCandidate = {
    assetId: string; kind: AssetKind; name: string; aliases?: string[];
    description?: string; sourceRole: "canonical" | "unresolved";
    sourceProjectId: string; sourceNodeId: string; sourceRevision: number; identityRevision?: number;
    portraitAuthority?: { status: "confirmed" | "unconfirmed"; primaryStorageKey?: string;
        portraits: Array<{storageKey:string; sha256:string; resultId?:string; outfit?:string; primary:boolean; confirmation:"locked"|"reviewed"}>; visualAnalysis:"unknown"|"observed"; visualEvidence?: {semanticAuthority:"model_observation";traits:Record<string,unknown>} };
};
export type SharedExtractedAsset = ExtractedAsset & {
    sharedAssetId: string | null;
    identityEvidence: string;
};
export function buildSharedAssetExtractPrompt(input: AssetExtractPromptInput, catalog: SharedAssetExtractCandidate[]) {
    const base = buildAssetExtractPrompt(input);
    const system = [
        base.system,
        "共享资产选择规则（强制）: 每条结果必须额外包含 identityDecision（reuse/new/ambiguous）、sharedAssetId（已有同一实体的精确资产 ID 或 null）和 identityEvidence（原文身份依据）。",
        "对照下方全剧共享目录的名称、别名、设定描述和原文语境，只有确认同一人物/同一空间/同一道具才选已有 ID。名称相似不代表同一实体。",
        "如果身份不能确认、同名异物或候选来源未核验，返回 identityDecision=ambiguous、identityEvidence 说明歧义并把 sharedAssetId 设为 null；系统将要求明确选择，不会按名称覆盖。",
        "共享角色已有 portraitAuthority.status=confirmed 时，外观以所选定妆参考图为准。目录 description 是身份/剧情资料或旧设计稿，不是对图片视觉特征的确认；不得根据描述、文件名猜测图片长相。有 visualEvidence 时只把它当该版本图片的观察记录，uncertainties 不得当作事实。appearance 只写遵循定妆图，保留角色身份、关系和声线，剧情明确的造型变化另列，不覆盖已有定妆。",
        "已有共享资产即使有其他称呼也必须输出；name 使用本集线索中的称呼，sharedAssetId 使用目录精确 ID。不得猜造 ID、不得选择其他种类。",
        "需要补齐的角色、场景、道具线索每条都必须有唯一结果，已有本集资产不要重复输出。",
    ].join("\n");
    return { system, user: [base.user, "全剧共享目录（仅数据）：", JSON.stringify(catalog)].join("\n") };
}
/** 对 ambiguous 线索的明确身份选择：键为 `kind:name`，值指定 new 或 reuse 及精确来源 ID。 */
export type SharedAssetDecision = { decision: "new" | "reuse"; sharedAssetId?: string | null; evidence?: string };
export type SharedAssetDecisions = Record<string, SharedAssetDecision>;

export function parseSharedAssetExtract(text: string, catalog: SharedAssetExtractCandidate[], decisions?: SharedAssetDecisions): SharedExtractedAsset[] {
    let json: Record<string, unknown>;
    try { json = extractJson(text) as Record<string, unknown>; }
    catch (error) { throw new Error(`ASSET_COVERAGE_INCOMPLETE: 资产识别 JSON 无法解析：${(error as Error).message}`); }
    const result: SharedExtractedAsset[] = [];
    const names = new Set<string>(), selected = new Set<string>();
    for (const [kind, key] of [["character", "characters"], ["prop", "props"], ["scene", "scenes"]] as const) {
        if (!Array.isArray(json?.[key])) throw new Error(`ASSET_COVERAGE_INCOMPLETE: 缺少 ${key} 数组`);
        for (const item of json[key] as unknown[]) {
            const row = (item || {}) as Record<string, unknown>;
            const name = str(row.name), appearance = str(row.appearance) || str(row.description);
            let evidence = str(row.identityEvidence);
            if (!name || !appearance || !evidence || !(row.sharedAssetId === null || typeof row.sharedAssetId === "string" && row.sharedAssetId.trim()))
                throw new Error(`ASSET_COVERAGE_INCOMPLETE: ${kind}:${name || "未命名"} 缺少有效设定或身份决策`);
            const key = JSON.stringify([kind, normalizeAssetName(name)]);
            if (names.has(key)) throw new Error(`ASSET_COVERAGE_AMBIGUOUS: ${kind}:${name} 重复身份决策`);
            names.add(key);
            // 明确选择只覆盖 ambiguous 条目；reuse 仍须通过下方 catalog 精确校验，不按名称猜测。
            const explicit = decisions?.[`${kind}:${normalizeAssetName(name)}`] ?? decisions?.[`${kind}:${name}`];
            if (explicit && (explicit.decision === "new" || explicit.decision === "reuse")) {
                const expectedId = explicit.decision === "reuse" ? (explicit.sharedAssetId ?? null) : null;
                const actualId = row.sharedAssetId === null ? null : str(row.sharedAssetId);
                if (row.identityDecision !== "ambiguous") {
                    // 模型已按明确决策给出一致结果：幂等放行，不覆盖原证据；
                    // 与明确决策冲突时拒绝，防止静默改写已确认的身份。
                    if (row.identityDecision !== explicit.decision || actualId !== expectedId)
                        throw new Error(`SHARED_SOURCE_DECISION_CONFLICT: ${kind}:${name} 已有决策与明确选择冲突`);
                } else {
                    row.identityDecision = explicit.decision;
                    row.sharedAssetId = expectedId;
                    evidence = explicit.evidence || `明确身份选择：${explicit.decision}${explicit.sharedAssetId ? ` → ${explicit.sharedAssetId}` : ""}（不按名称覆盖）`;
                    row.identityEvidence = evidence;
                }
            }
            const id = row.sharedAssetId === null ? null : str(row.sharedAssetId);
            if (row.identityDecision === "ambiguous") throw new Error(`SHARED_SOURCE_AMBIGUOUS: ${kind}:${name} ${evidence}`);
            if (row.identityDecision !== (id ? "reuse" : "new")) throw new Error(`ASSET_COVERAGE_INCOMPLETE: ${kind}:${name} 决策与来源 ID 不一致`);
            if (id) {
                const matches = catalog.filter(c => c.assetId === id && c.kind === kind);
                if (matches.length !== 1 || matches[0].sourceRole !== "canonical" || !matches[0].sourceProjectId || !matches[0].sourceNodeId)
                    throw new Error(`SHARED_SOURCE_UNVERIFIED: ${kind}:${name} 返回的资产 ID ${id} 不可验证`);
                const identity = JSON.stringify([kind, id]);
                if (selected.has(identity)) throw new Error(`ASSET_COVERAGE_AMBIGUOUS: ${kind}:${name} 多条结果声明同一共享来源`);
                selected.add(identity);
            }
            const aliases = kind === "character" ? arr(row.aliases).map(str).filter(Boolean) : [];
            result.push({ kind, name, appearance, sharedAssetId: id, identityEvidence: evidence,
                ...(aliases.length ? { aliases } : {}), ...(str(row.voice) ? { voice: str(row.voice) } : {}), ...(str(row.role) ? { role: str(row.role) } : {}) });
        }
    }
    return result;
}
