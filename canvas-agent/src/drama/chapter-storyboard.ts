import {BoundsMs} from "./pacing.js";
/**
 * 章节分镜草案 → 正式制作稿的 Shot / Clip 计划（纯函数，不写库、不调模型）。
 *
 * 方案 A 的第二跳：一次提示词产出的「场次 → 镜头 → 台词」草案，在这里被翻译成
 * `replace_director_scene_storyboard` 能直接吃的形状。规则全部来自
 * backend/src/drama/scene-storyboard.ts 的硬校验，写错一条就会被拒：
 * - 镜头只给正整数 `duration_frames`，**不能出现** start_frame / end_frame；
 * - 镜头必须属于某个 environmentId 场次（scene_id）；
 * - 同一场次只有一个叙事时间线（默认 main）；
 * - Clip 不保存任何帧窗字段，时长由镜头时长求和派生；
 * - 每个 Clip 必须完整覆盖本场次的镜头，且镜头顺序与片中位置一致。
 *
 * 这里不猜剧情、不改写画面描述，只做时长量化、分段与稳定 ID，让「同一章跑两次」得到
 * 同一批 ID，重跑幂等、不会在制作稿里堆重复镜头。
 */
import {
    ShotMs as yingceShotMs,
    PacingRelaxed,
    DialogueStandard,
    DialogueCustom,
    SegmentFixed,
    SegmentShotsForVideo,
    segmentLimits,
    customDialogueRule,
    dialogueRuleFor,
    SpokenMs,
    type DialogueRule,
    ShotTarget,
    LineTarget,
    type CustomDialogueParams,
    type DurationOptions,
} from "./pacing.js";

/** Derived evidence from the exact authoritative joined episode source, not a
 * second source document or semantic acceptance. Model replies cannot supply it. */
export type ChapterSourceAnchor = { unit: "utf16"; start: number; end: number; sourceDigest: string };

/** An Agent-authored line retains its exact wording and explicit speech window.
 * Off-screen voice does not add a visible character reference. */
export type AuthoredStoryboardLine = {
    speaker: string;
    text: string;
    voiceover?: boolean;
    delivery?: string;
    localStartFrame: number;
    localEndFrame: number;
};

export type ChapterBeat = {
    /** 镜头标题，进 Shot.title。 */
    title: string;
    /** 画面描述，进 Shot.visual；H3 提示词正文的主要来源。 */
    visual: string;
    /** 运镜，进 Shot.camera；省略时按固定镜头处理。 */
    camera?: string;
    /** 时长（秒，允许小数）；按 fps 量化成帧。 */
    seconds: number;
    /** 模型抄录的原表镜号，只用于对齐，绝不单独锁定时长。 */
    sourceShotNumber?: number;
    /** 仅由服务端完整核对原表后设置，不从模型回包读取。 */
    timedSource?: { seconds: number; dialogues: Array<{ speaker: string; text: string }> };
    /** 本镜台词全文；与 speaker 同时给出时才写入。 */
    dialogue?: string;
    /** Agent-authored multi-speaker lines. Use instead of the legacy dialogue/speaker pair. */
    dialogues?: AuthoredStoryboardLine[];
    /** Optional fully authored camera; no focal length or framing inference. */
    cameraDetails?: ShotCamera;
    audio?: string;
    /** 台词说话人称呼（契约里 speakerName 路径，不需要先登记 Subject）。 */
    speaker?: string;
    /** 本镜出场角色（character_registry.id，已在 parse 阶段白名单过滤）；进 Shot.characters。 */
    characterIds?: string[];
    /** Voice-only characters explicitly not visible in this shot. */
    offscreenCharacterIds?: string[];
    /** Original Hermes reference labels travel with their own beat/shot, including fitted continuations. */
    hermesReferenceTraceMode?: "unresolved";
    hermesCharacterNames?: string[];
    hermesPropNames?: string[];
    hermesSceneName?: string;
    /** 本镜道具（asset_cards.id, kind=prop，已在 parse 阶段白名单过滤）；进 shotInputs.assetIds。 */
    propIds?: string[];
    /** 本镜场景引用（environmentId）；只作结构化记录，Shot.scene_id 仍用场次 environmentId。 */
    sceneId?: string;
    /**
     * 景别（特写/近景/中景/全景/远景）。影策 shotSize 的本地形式：
     * 由模型明确给出，不再靠正则从运镜词里猜——猜出来的值经常兜底成 MS，
     * 整集景别单调。
     */
    shotSize?: string;
    /**
     * 本镜起幅画面描述（影策 imagePrompt）：人物站位与朝向、动作、表情、构图、光线、环境。
     * 与 videoPrompt 分开，是因为 H3 首帧构图和镜内运动是两件事。
     */
    imagePrompt?: string;
    /**
     * 本镜镜内动作与运镜的时序描述（影策 videoPrompt）：按时间顺序写清起止。
     */
    videoPrompt?: string;
    /**
     * 本镜的动作（影策 action）：画面里具体发生了什么，区别于静态构图。
     */
    action?: string;
    /**
     * 本镜对应的原文小句（影策 sourceQuote）：回指原稿，便于核对与追责。
     */
    sourceQuote?: string;
    sourceAnchor?: ChapterSourceAnchor;
};

export type ChapterScenePlan = {
    /** 章节内的场次键，只用于生成稳定 ID，不进正式稿。 */
    sceneKey: string;
    /** 场次名；仅用于诊断输出。 */
    sceneName?: string;
    /** 已登记的场景环境 ID（scene_registry 的 id），写进 Shot.scene_id。 */
    environmentId: string;
    beats: ChapterBeat[];
};

export type ChapterStoryboardInput = {
    /** 章节标识（建议用分集 ID 或章节 hash），参与稳定 ID 计算。 */
    chapterId: string;
    scenes: ChapterScenePlan[];
    /** 帧率，默认 24（与制作稿 fps_num/fps_den 一致）。 */
    fps?: number;
    /** 单段 Clip 的目标时长上限，默认 5 秒；以 H3 实际档位为准由调用方覆盖。 */
    clipSeconds?: number;
    /** 单镜最短时长，默认 1 秒；过短的镜头被抬到该值而不是被丢弃。 */
    minShotSeconds?: number;
    /** 叙事时间线，默认 main。 */
    timelineId?: string;
    /** Clip 执行模式；默认 T2VA（无参考图）。绑定了身份/场景参考时传 Ref2VA。 */
    executionMode?: SegmentExecutionMode;
    /** 影策节奏档位（rapid/fast/standard/relaxed/slow）：beat.seconds 作为 hint 经 ShotMs 夹到该档范围。默认 relaxed（舒缓，情绪戏可到8秒）。 */
    pacing?: string;
    /** 影策对白密度（dense/standard/sparse/custom），影响台词撑长镜头的计算。默认 standard。 */
    dialogueMode?: string;
    /**
     * 自定义对白四参数；仅当 dialogueMode=custom 时生效。
     * speechRate/lineSeconds/lineMaxRunes/linePauseMs 由 pacing.normalized 夹到影策合法范围。
     */
    customDialogueRule?: CustomDialogueParams;
    /**
     * 剧情段切分模式：auto / fixed / range（影策 SegmentMode）。
     * 不传时保持旧的「目标 clipSeconds 装箱」行为，向后兼容；传入后用 SegmentShotsForVideo 真实切段。
     */
    /** Keep the current Agent's authored Shot timing and composition. */
    timingPolicy?: "authored";
    segmentMode?: string;
    /** fixed 模式单段秒数；默认取 clipSeconds。 */
    segmentSeconds?: number;
    /** range 模式单段秒数下限；默认 8。 */
    segmentMinSeconds?: number;
    /** range 模式单段秒数上限；默认取 clipSeconds（或 15）。 */
    segmentMaxSeconds?: number;
    /**
     * 目标单集秒数；仅用于 ShotTarget/LineTarget 轻量估算诊断，不改写 LLM 产出的镜头/台词。
     */
    episodeSeconds?: number;
    /** Explicit reference budget for newly planned clips. Reserve any runtime-added frame outside this value. */
    maxReferenceImages?: number;
    /** Capacity includes a possible extra tail image at same-scene boundaries. */
    reserveTailImage?: boolean;
};

/** 编译器（canvas_source_contract.py）只认这七个景别，写别的值直接判非法。 */
export type ShotFraming = "EWS" | "WS" | "FS" | "MS" | "MCU" | "CU" | "ECU";

/**
 * Shot.camera 是对象而不是一句运镜描述。编译器强制要求 `framing` 与 `editorial_reason`
 * 非空（`INVALID_SUBJECT_SOURCE`），缺了连发布都过不去 —— 这正是「写稿成功、画布没东西」的根因之一。
 */
export type ShotCamera = {
    description: string;
    framing: ShotFraming;
    editorial_reason: string;
    lens_mm: number;
    sensor_basis: string;
    shutter_angle: number;
};

export type PlannedShot = {
    id: string;
    scene_id: string;
    /** 模型在 beat 上指定的具体场景 entity id；Shot.scene_id 仍受场次归属约束，此值落到 shotInputs.sceneAssetId。 */
    sceneEnvironmentId?: string;
    timeline_id: string;
    story_order: number;
    title: string;
    visual: string;
    camera: ShotCamera;
    duration_frames: number;
    duration_seconds: number;
    dialogue?: { speaker: string; text: string };
    dialogues?: Array<{ speaker: string; text: string }>;
    authoredDialogues?: AuthoredStoryboardLine[];
    audio?: string;
    /** 本镜出场角色 ID（白名单过滤后），写进 op.shots[].characters。 */
    characters?: string[];
    offscreenCharacterIds?: string[];
    /** Original Hermes reference labels travel with their own beat/shot, including fitted continuations. */
    hermesReferenceTraceMode?: "unresolved";
    hermesCharacterNames?: string[];
    hermesPropNames?: string[];
    hermesSceneName?: string;
    /** 本镜道具资产 ID（asset_cards.id, kind=prop，白名单过滤后），写进 shotInputs.assetIds。 */
    propAssetIds?: string[];
    /** 本镜动作（影策 action），与静态构图分开；提示词按「动作 + 构图 + 运动」组织。 */
    action?: string;
    /** 本镜起幅画面（影策 imagePrompt）：站位、朝向、表情、构图、光线、环境。 */
    imagePrompt?: string;
    /** 本镜镜内动作与运镜的时序描述（影策 videoPrompt）。 */
    videoPrompt?: string;
    /** 本镜对应原文小句（影策 sourceQuote），供核对。 */
    sourceQuote?: string;
    sourceAnchor?: ChapterSourceAnchor;
};

/** H3 的执行模式枚举；`h3` 不是合法值，必须落到这五个之一。 */
export type SegmentExecutionMode = "T2VA" | "I2VA" | "FL2VA" | "L2VA" | "Ref2VA";

export type PlannedSegment = {
    id: string;
    shot_ids: string[];
    /** 交付给 H3 的批次模式；无参考图时用 T2VA，有身份/场景参考时用 Ref2VA。 */
    mode: SegmentExecutionMode;
};

export type StoryboardPlan = {
    shots: PlannedShot[];
    segments: PlannedSegment[];
    totalFrames: number;
    totalSeconds: number;
    /** 非致命提示：镜头被抬到最短时长、单镜超过单段上限而独占一段等。 */
    diagnostics: string[];
    /** 仅在传入 episodeSeconds 时给出：影策 ShotTarget/LineTarget 估算与实际产出对照。 */
    episodeTargets?: {
        episodeSeconds: number;
        shotTarget: number;
        lineTarget: number;
        actualShots: number;
        actualLines: number;
    };
};

const DEFAULT_FPS = 24;
// 对齐影策：剧情段目标 8–15 秒（编译器硬限 4–15）。影策真实段多为 10–11 秒，
// 旧默认 5 秒导致实测每段只有 5–6 秒，远低于 UI 标注的「剧情段8–15秒」。
const DEFAULT_CLIP_SECONDS = 10;
const DEFAULT_MIN_SHOT_SECONDS = 1;

/**
 * 稳定 ID 只要求「同输入同输出、不同输入不同输出」，不需要密码学强度：
 * 用 FNV-1a 两轮得到 ~62 bit，浏览器与 Node 都能跑（不引入 node:crypto）。
 */
function stableId(prefix: string, ...parts: Array<string | number>) {
    const text = parts.map(value => String(value)).join("|");
    let first = 0x811c9dc5, second = 0x01000193;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        first = Math.imul(first ^ code, 0x01000193) >>> 0;
        second = Math.imul(second + code, 0x85ebca6b) >>> 0;
        second = (second ^ (second >>> 13)) >>> 0;
    }
    return `${prefix}-${first.toString(36)}${second.toString(36)}`.slice(0, prefix.length + 1 + 12);
}

/**
 * 从运镜/画面文字里认景别。认不出来就按中景（MS）——它是能同时容纳动作与表情的
 * 安全档位；猜错景别不会阻断编译，但缺 `framing` 会。
 * 正常路径应该由模型明确给出 shotSize（见 ChapterBeat.shotSize），这里只是兜底。
 */
export function inferFraming(text: string): ShotFraming {
    const value = String(text || "");
    if (/大特写|极端特写/.test(value)) return "ECU";
    if (/特写/.test(value)) return "CU";
    if (/近景/.test(value)) return "MCU";
    if (/中景/.test(value)) return "MS";
    if (/全身/.test(value)) return "FS";
    if (/大远景|极远景/.test(value)) return "EWS";
    if (/全景|远景|空镜/.test(value)) return "WS";
    return "MS";
}

/** 影策 shotSize 中文档位 → 编译器认的七档景别。 */
export function framingOfShotSize(shotSize?: string): ShotFraming | undefined {
    const value = String(shotSize || "").trim();
    if (!value) return undefined;
    if (/大远|极远/.test(value)) return "EWS";
    if (/全景|远景|空镜/.test(value)) return "WS";
    if (/全身/.test(value)) return "FS";
    if (/中景/.test(value)) return "MS";
    if (/近景/.test(value)) return "MCU";
    if (/大特写|极端特写/.test(value)) return "ECU";
    if (/特写/.test(value)) return "CU";
    return inferFraming(value);
}

/** 焦距跟着景别走：特写用长焦压缩，全景用广角交代空间。 */
const LENS_BY_FRAMING: Record<ShotFraming, number> = { EWS: 24, WS: 28, FS: 35, MS: 50, MCU: 85, CU: 85, ECU: 100 };

/**
 * 组装 Shot.camera。`framing` 与 `editorial_reason` 是编译器必填项。
 *
 * 旧实现把运镜词同时塞进 description 和 editorial_reason，产出「中景跟拍」这种
 * 复制粘贴的假理由——面板上看着齐全，实际没有任何创作信息。
 * 现在的取值顺序：
 * - framing：模型给的 shotSize > 运镜/画面文字里认出来的景别 > 中景兜底；
 * - description：运镜词；没有就按画面描述首句，再没有才用固定机位；
 * - editorial_reason：模型给的创作依据（beat.action / sourceQuote）> 画面描述首句。
 *   宁可写画面要点，也不再把运镜词复制一遍。
 */
export function buildShotCamera(input: { camera?: string; visual?: string; framing?: ShotFraming; shotSize?: string; rationale?: string }): ShotCamera {
    const movement = String(input.camera || "").trim();
    const visual = String(input.visual || "").trim();
    const framing = input.framing || framingOfShotSize(input.shotSize) || inferFraming(movement || visual);
    const description = movement || visual.split(/[。；;]/)[0]?.trim() || "固定机位，按画面描述构图";
    const rationale = String(input.rationale || "").trim() || visual.slice(0, 60) || "推进当前节拍的情绪落点";
    return {
        description,
        framing,
        editorial_reason: rationale,
        lens_mm: LENS_BY_FRAMING[framing],
        sensor_basis: "full-frame equivalent",
        shutter_angle: 180,
    };
}

/**
 * 场景级写镜预演：复用 planChapterStoryboard 与 toSceneStoryboardOps，
 * 返回可直接提交的 ops 与供人核对的 preview；纯函数，不写库、不分配 ID 以外的东西。
 * MCP 的 production_write_storyboard 与制作台改编共用这一条路径，避免两套装箱/诊断逻辑漂移。
 */
export function planStoryboardWriteOps(input: {
    chapterId: string;
    scene: Parameters<typeof planSceneSegments>[1];
    fps?: number;
    timelineId?: string;
    clipSeconds?: number;
    pacing?: ChapterStoryboardInput["pacing"];
    dialogueMode?: ChapterStoryboardInput["dialogueMode"];
    executionMode?: ChapterStoryboardInput["executionMode"];
    /** 剧本场次稳定 ID；省略时按 environmentId 兜底，与 toSceneStoryboardOps 的既有行为一致。 */
    sceneId?: string;
    /**
     * 该场次原有的 Clip ID 序列。已有场次必须保留原 Clip ID 集合
     * （后端 SCENE_STORYBOARD_SEGMENTS），分段数不一致时直接报可读错误，不交给后端拒绝。
     */
    clipIds?: string[];
    /** replace=只能换镜（保留原 Clip 集合）；rebuild=整场重建，可改分段数。 */
    opType?: "replace_director_scene_storyboard" | "rebuild_director_scene_storyboard";
    /** 没有现成 Clip ID 时的目标段数；与 clipIds 二选一，优先 clipIds.length。 */
    clipCount?: number;
    /** MCP duration search: find the closest greedy Clip count without rebuilding Shots for each trial. */
    fitClipCount?: number;
    timingPolicy?: "authored";
}) {
    const planningInput: ChapterStoryboardInput = {
        chapterId: input.chapterId,
        scenes: [input.scene],
        fps: input.fps,
        timelineId: input.timelineId,
        clipSeconds: input.clipSeconds ?? DEFAULT_CLIP_SECONDS,
        pacing: input.pacing,
        dialogueMode: input.dialogueMode,
        executionMode: input.executionMode,
        timingPolicy: input.timingPolicy,
    };
    let plan = planChapterStoryboard(planningInput);
    const fps = Math.max(1, Math.floor(input.fps ?? DEFAULT_FPS));
    const preferredCount = input.timingPolicy === "authored" ? undefined : input.fitClipCount;
    if (preferredCount && plan.segments.length !== preferredCount) {
        const initialFrames = storyboardClipFrames(input.clipSeconds, fps);
        const testedFrames = new Set([initialFrames]);
        let bestDiff = Math.abs(plan.segments.length - preferredCount);
        // Preserve the old first match / closest match policy and 0.05s search grid.
        // The grouping predicate only reacts to integer-frame thresholds.
        for (let hundredths = 400; hundredths < 1500; hundredths += 5) {
            const candidateSeconds = hundredths / 100;
            const candidateFrames = storyboardClipFrames(candidateSeconds, fps);
            if (testedFrames.has(candidateFrames)) continue;
            testedFrames.add(candidateFrames);
            const count = groupSceneShots(plan.shots, candidateFrames, fps).length;
            const diff = Math.abs(count - preferredCount);
            if (diff < bestDiff) {
                bestDiff = diff;
                planningInput.clipSeconds = candidateSeconds;
                if (!diff) break;
            }
        }
        if (storyboardClipFrames(planningInput.clipSeconds, fps) !== initialFrames)
            plan = planChapterStoryboard(planningInput);
    }
    const environmentId = String(input.scene.environmentId || "").trim();
    // A requested number of Clips is a partition constraint, not permission
    // to speed up dialogue, truncate actions, or change authored frame timing.
    const target = input.clipIds?.length ?? input.clipCount;
    if (target && plan.segments.length !== target) {
        const shots = plan.shots;
        const maxFrames = 15 * fps, minFrames = 4 * fps;
        const preferredFrames = Math.min(maxFrames, storyboardClipFrames(planningInput.clipSeconds, fps));
        // Dynamic programming over contiguous Shot ranges, retaining all frames.
        // Prefer lengths close to the target; ties preserve the earliest cut.
        const dp = Array.from({length:target+1},()=>new Map<number,{cost:number; cuts:number[]}>());
        dp[0].set(0,{cost:0,cuts:[]});
        for(let count=1;count<=target;count++) {
            for(const [start,prior] of dp[count-1]) {
                let frames=0;
                for(let end=start+1;end<=shots.length;end++) {
                    frames+=shots[end-1].duration_frames;
                    if(frames>maxFrames) break;
                    if(frames<minFrames) continue;
                    const cost=prior.cost+(frames-preferredFrames)**2;
                    const best=dp[count].get(end);
                    if(!best||cost<best.cost) dp[count].set(end,{cost,cuts:[...prior.cuts,end]});
                }
            }
        }
        const exact=dp[target].get(shots.length);
        if(!exact) throw new Error(`STORYBOARD_WRITE_CLIP_IDS_MISMATCH: ${target} 段无法在不压缩镜头与对白的情况下满足 4–15 秒；当前自然分段 ${plan.segments.length} 段，请调整 Clip 分组或重建场次`);
        const mode=plan.segments[0]?.mode ?? "Ref2VA";
        let begin=0;
        plan.segments=exact.cuts.map(end=>{
            const shot_ids=shots.slice(begin,end).map(shot=>shot.id);
            begin=end;
            return {id:stableId("clip",input.chapterId,environmentId,shot_ids.join(",")),shot_ids,mode};
        });
        plan.diagnostics.push(`保持原镜头时长和对白，按 ${target} 段目标重新分组`);
    }
    const planned = toSceneStoryboardOps(plan, new Map([[environmentId, input.sceneId || environmentId]]));
    const ops = input.opType === "rebuild_director_scene_storyboard"
        ? planned.map(op => ({ ...op, type: "rebuild_director_scene_storyboard" as const }))
        : planned;
    // 已有场次的分段集合必须沿用原 Clip ID；数量不一致时前端化报错，别让后端 400 把原因藏起来。
    if (input.clipIds?.length) {
        const segments = ops[0]?.segments ?? [];
        if (segments.length !== input.clipIds.length) {
            throw new Error(
                `STORYBOARD_WRITE_CLIP_IDS_MISMATCH: 现有场次 ${input.clipIds.length} 个 Clip，本次分段 ${segments.length} 个；调整 clipSeconds 让分段数与现有 Clip 集合一致，或先整条删除该场 Clip 再写`,
            );
        }
        segments.forEach((segment, index) => { segment.id = input.clipIds![index]; });
    }
    const totalSeconds = Number((plan.shots.reduce((sum, shot) => sum + shot.duration_frames, 0) / fps).toFixed(3));
    return {
        ops,
        preview: {
            shots: plan.shots.length,
            segments: plan.segments.length,
            totalSeconds,
            framings: plan.shots.map(shot => shot.camera?.framing),
            durations: plan.shots.map(shot => shot.duration_seconds),
        },
        diagnostics: plan.diagnostics,
    };
}

/**
 * 把章节草案排成可直接提交的 Shot / Clip 计划。
 * 结构性错误（没有场次、场次没有镜头、环境 ID 为空）抛 `CODE: message`，与制作台的报错风格一致。
 */
export function planChapterStoryboard(input: ChapterStoryboardInput): StoryboardPlan {
    const fps = Math.max(1, Math.floor(input.fps ?? DEFAULT_FPS));
    const clipFrames = storyboardClipFrames(input.clipSeconds, fps);
    const authored = input.timingPolicy === "authored";
    const minFrames = Math.max(1, Math.round(Math.max(0.1, input.minShotSeconds ?? DEFAULT_MIN_SHOT_SECONDS) * fps));
    if (minFrames > 15 * fps) throw new Error("CLIP_DURATION_OUT_OF_RANGE: 单镜最小时长不能大于 15 秒");
    const timelineId = (input.timelineId || "main").trim() || "main";
    // 编译器只认 T2VA/I2VA/FL2VA/L2VA/Ref2VA；新版工作台段默认走 Ref2VA
    // （带角色/场景/道具参考，避免无脑 T2VA 让参考图永远不进片）。显式传入时仍可覆盖。
    const mode: SegmentExecutionMode = input.executionMode || "Ref2VA";
    const resolvedPacing = input.pacing || PacingRelaxed;
    const resolvedDialogueMode = input.dialogueMode || DialogueStandard;
    // 影策自定义对白：custom 档用四参数构造规则（经 Normalized 夹紧/补齐），其余档沿用预设。
    const customRule = resolvedDialogueMode === DialogueCustom
        ? customDialogueRule(input.customDialogueRule ?? {})
        : undefined;
    const scenes = (input.scenes || []).filter(scene => scene && Array.isArray(scene.beats));
    if (authored && scenes.length !== input.scenes.length) throw new Error("AUTHORED_STORYBOARD_INVALID: 场次结构不完整");
    if (authored && input.segmentMode) throw new Error("AUTHORED_STORYBOARD_INVALID: 直接创作按完整原镜头分组，不启用自动节奏切分");
    if (!scenes.length) throw new Error("CHAPTER_STORYBOARD_EMPTY: 章节草案没有场次");
    if (!input.chapterId?.trim()) throw new Error("CHAPTER_STORYBOARD_CHAPTER: 缺少章节标识");

    const shots: PlannedShot[] = [];
    /** 与 shots 一一对应的场景名，供 SegmentShotsForVideo 做「场景切换断开」。 */
    const shotScenes: string[] = [];
    const segments: PlannedSegment[] = [];
    const diagnostics: string[] = [];
    let order = 0;

    for (const scene of scenes) {
        const environmentId = String(scene.environmentId || "").trim();
        if (!environmentId) throw new Error(`CHAPTER_STORYBOARD_ENVIRONMENT: 场次 ${scene.sceneKey || "(未命名)"} 缺少 environmentId`);
        // 影策分镜没有「画面描述」字段：画面正文写在 action；visual 兼容存量数据，两者有一即可。
        const rule = customRule ?? dialogueRuleFor(resolvedDialogueMode);
        if (authored) for (const [index, beat] of scene.beats.entries()) {
            if (!beat || !String(beat.title || "").trim() || !String(beat.visual || beat.action || "").trim())
                throw new Error(`AUTHORED_STORYBOARD_INVALID: 场次 ${scene.sceneKey || environmentId} 第 ${index + 1} 镜缺少标题或画面，未删除任何镜头`);
            if (!Number.isFinite(beat.seconds) || beat.seconds <= 0 || beat.seconds > 15)
                throw new Error(`CLIP_DURATION_OUT_OF_RANGE: 镜头「${beat.title}」原定时长必须大于 0 且 ≤15 秒，请拆镜而非压缩动作`);
            if (beat.timedSource || beat.sourceAnchor) throw new Error("AUTHORED_STORYBOARD_INVALID: 原表锁定及原文校验证据由 Backend 生成，不接受调用方自报");
            if (Array.isArray(beat.dialogues) && (beat.speaker || beat.dialogue))
                throw new Error(`AUTHORED_STORYBOARD_INVALID: 镜头「${beat.title}」不能同时提供单句与多句对白`);
            if (Boolean(beat.speaker?.trim()) !== Boolean(beat.dialogue?.trim()))
                throw new Error(`AUTHORED_STORYBOARD_INVALID: 镜头「${beat.title}」对白缺少说话人或正文`);
            if (beat.offscreenCharacterIds?.some(id => beat.characterIds?.includes(id)))
                throw new Error(`AUTHORED_STORYBOARD_INVALID: 镜头「${beat.title}」同一角色不能同时声明可见及仅画外音`);
        }
        const beats = authored ? scene.beats : scene.beats.filter(beat => beat && String(beat.visual || beat.action || "").trim())
            .flatMap(beat => splitSpokenBeat(beat, rule, diagnostics));
        if (!beats.length) throw new Error(`CHAPTER_STORYBOARD_BEATS: 场次 ${scene.sceneKey || environmentId} 没有可用镜头`);
        // 场景切换断开用得到：优先场景名，其次场次键 / 环境 ID。
        const sceneLabel = String(scene.sceneName || scene.sceneKey || environmentId).trim() || environmentId;

        const sceneShots: PlannedShot[] = [];
        beats.forEach((beat, beatIndex) => {
            // 影策节奏：beat.seconds 是时长 hint，经 ShotMs 按 pacing 档位夹到范围（默认 relaxed 2.5–8s），
            // 并按 beat.dialogue 台词长度拟合（保证逐字台词说得完）。不再把 hint 直接乘 fps（旧逻辑全给3秒→镜头急）。
            const rawHint = Number(beat.seconds);
            // 时长以草案给的 seconds 为准；情绪/动作只在不给 hint 时兜一个短值。
            // 旧逻辑把含「笑/望/坐/酒」这类常见字的镜头一律抬到 7 秒，导致中位数 7 秒、
            // 一段只装一个镜头。H3 单段上限 15 秒，单镜压到 5 秒才能让一段装下 2–3 镜。
            const hint = Number.isFinite(rawHint) && rawHint > 0 ? rawHint : 4;
            const shotMs = yingceShotMs(
                hint,
                String(beat.dialogue || ""),
                resolvedPacing,
                resolvedDialogueMode,
                customRule,
            );
            // 原表的时码是已排定的镜头长度，不能再按对白字符数拉伸。
            const rawFrames = Math.round((authored ? hint : beat.timedSource?.seconds ?? shotMs / 1000) * fps);
            // H3 单段硬上限 15 秒：影策通用 fitDialogue 上限是 60 秒，台词一长就会拟合出
            // 16~23 秒的镜头，分段层的 maxClipFrames 只切多镜、切不开单镜自身超长，
            // 到编译器才被 4–15 秒校验拒收。这里在转帧处钳到 15 秒并留诊断，让问题前移到拆镜阶段。
            const h3MaxFrames = Math.round(15 * fps);
            if (rawFrames > h3MaxFrames && beat.timedSource) throw new Error(`CLIP_DURATION_OUT_OF_RANGE: 锁定时码镜头「${beat.title}」${(rawFrames/fps).toFixed(2)} 秒超过 15 秒，请按原文拆镜，不压缩对白`);
            const cappedFrames = authored ? rawFrames : Math.min(h3MaxFrames, rawFrames);
            if (cappedFrames < rawFrames) {
                diagnostics.push(`镜头「${String(beat.title || `镜头 ${beatIndex + 1}`)}」台词拟合时长 ${(rawFrames / fps).toFixed(1)}s 超过 H3 单段上限 15s，已压到 15s；建议在草案里把该镜台词拆成两镜`);
            }
            // 单镜超过 5 秒会让一段只剩一镜；超过时留诊断，提示把长台词按 16 字拆成多镜。
            if (authored && (beat.seconds*1000>BoundsMs(resolvedPacing)[1])) diagnostics.push(`镜头「${beat.title}」${beat.seconds}s 超出当前节奏建议范围；保留作者时长，检查创作意图及对白承载。`);
            if (!authored && cappedFrames > Math.round(5 * fps)) {
                const dialogueRun = Array.from(String(beat.dialogue || "")).length;
                diagnostics.push(`镜头「${String(beat.title || `镜头 ${beatIndex + 1}`)}」${(cappedFrames / fps).toFixed(1)}s 偏长${dialogueRun > 16 ? `（台词 ${dialogueRun} 字，建议拆成多镜，每镜 ≤16 字）` : ""}；建议压缩 seconds 或拆镜`);
            }
            const durationFrames = authored ? rawFrames : Math.max(minFrames, cappedFrames);
            if (authored && durationFrames <= 0) throw new Error(`AUTHORED_STORYBOARD_INVALID: 镜头「${beat.title}」不足一帧`);
            if (!authored && Number.isFinite(hint) && hint > 0 && durationFrames !== Math.round(hint * fps)) {
                diagnostics.push(`镜头「${beat.title}」时长按节奏档位从 ${hint}s 调整为 ${(durationFrames / fps).toFixed(1)}s`);
            }
            if (!Number.isFinite(hint) || hint <= 0) diagnostics.push(`镜头「${beat.title}」缺少有效时长，按节奏档位默认处理`);
            if (durationFrames > clipFrames) diagnostics.push(`镜头「${beat.title}」${durationFrames} 帧超过单段 ${clipFrames} 帧，将独占一段`);
            // 影策分镜没有「画面描述」字段：画面正文就是 action。visual 只做存量兼容——
            // 模型没给就不再编造，落空的 shot.visual 由下游（提示词/编译）回落到 action。
            const visualText = authored ? (beat.visual ?? "") : String(beat.visual || "").trim();
            const actionText = authored ? (beat.action ?? "") : String(beat.action || "").trim();
            const shot: PlannedShot = {
                id: stableId("shot", input.chapterId, scene.sceneKey || environmentId, beatIndex, beat.title, visualText || actionText),
                scene_id: environmentId,
                sceneEnvironmentId: String(beat.sceneId || "").trim() || undefined,
                timeline_id: timelineId,
                story_order: order + beatIndex,
                title: beat.title || `镜头 ${beatIndex + 1}`,
                visual: visualText,
                camera: authored && beat.cameraDetails ? { ...beat.cameraDetails } : buildShotCamera({
                    camera: beat.camera,
                    visual: visualText || actionText,
                    shotSize: beat.shotSize,
                    // 创作依据优先用动作/原文（真实信息），没有才退回画面描述首句。
                    rationale: actionText || String(beat.sourceQuote || "").trim(),
                }),
                duration_frames: durationFrames,
                duration_seconds: Number((durationFrames / fps).toFixed(3)),
                // 结构化引用透传：ID 已在 parseChapterDemand 按注册表/资产卡白名单过滤并保序去重。
                characters: [...new Set(beat.characterIds ?? [])],
                ...(beat.offscreenCharacterIds ? { offscreenCharacterIds: [...new Set(beat.offscreenCharacterIds)].filter(id => !beat.characterIds?.includes(id)) } : {}),
                ...(beat.hermesReferenceTraceMode ? { hermesReferenceTraceMode: beat.hermesReferenceTraceMode } : {}),
                ...(beat.hermesCharacterNames ? { hermesCharacterNames: [...beat.hermesCharacterNames] } : {}),
                ...(beat.hermesPropNames ? { hermesPropNames: [...beat.hermesPropNames] } : {}),
                ...(beat.hermesSceneName ? { hermesSceneName: beat.hermesSceneName } : {}),
                propAssetIds: [...new Set(beat.propIds ?? [])],
                ...(String(beat.action || "").trim() ? { action: authored ? beat.action! : String(beat.action).trim() } : {}),
                ...(String(beat.imagePrompt || "").trim() ? { imagePrompt: authored ? beat.imagePrompt! : String(beat.imagePrompt).trim() } : {}),
                ...(String(beat.videoPrompt || "").trim() ? { videoPrompt: authored ? beat.videoPrompt! : String(beat.videoPrompt).trim() } : {}),
                ...(String(beat.sourceQuote || "").trim() ? { sourceQuote: authored ? beat.sourceQuote! : String(beat.sourceQuote).trim() } : {}),
                ...(beat.sourceAnchor ? { sourceAnchor: beat.sourceAnchor } : {}),
            };
            const speaker = String(beat.speaker || "").trim();
            const text = String(beat.dialogue || "").trim();
            if (authored) {
                const lines: AuthoredStoryboardLine[] = beat.dialogues ?? (speaker && text ? [{
                    speaker, text: beat.dialogue!, localStartFrame: 0, localEndFrame: durationFrames,
                }] : []);
                let previousEnd = 0;
                for (const [index, line] of lines.entries()) {
                    if (!String(line.speaker || "").trim() || !String(line.text || "").trim()
                        || !Number.isInteger(line.localStartFrame) || !Number.isInteger(line.localEndFrame)
                        || line.localStartFrame < previousEnd || line.localEndFrame <= line.localStartFrame || line.localEndFrame > durationFrames)
                        throw new Error(`AUTHORED_DIALOGUE_WINDOW: 镜头「${beat.title}」第 ${index + 1} 句缺少说话人/正文，或时间窗无效/重叠，请修订创作稿`);
                    if (SpokenMs(line.text, rule) > ((line.localEndFrame - line.localStartFrame) / fps) * 1000 + 0.001)
                        throw new Error(`AUTHORED_DIALOGUE_TOO_LONG: 镜头「${beat.title}」第 ${index + 1} 句在当前节奏下无法完整说完，请调整对白时窗或拆镜，未删减原文`);
                    previousEnd = line.localEndFrame;
                }
                shot.authoredDialogues = lines.map(line => ({ ...line, speaker: line.speaker.trim() }));
                if (lines.length) {
                    shot.dialogues = shot.authoredDialogues.map(line => ({ speaker: line.speaker, text: line.text }));
                    shot.dialogue = shot.dialogues[0];
                }
                if (beat.audio !== undefined) shot.audio = beat.audio;
            } else if (beat.timedSource) {
                if (beat.timedSource.dialogues.length) {
                    shot.dialogues = beat.timedSource.dialogues;
                    shot.dialogue = shot.dialogues[0]; // 兼容只读单句的调用方
                }
            } else if (speaker && text) shot.dialogue = { speaker, text };
            else if (text && !speaker) diagnostics.push(`镜头「${beat.title}」有台词但没说话人，未写入对白`);
            // 分镜可拍性诊断：字段缺失不阻断（老数据仍能编译），但必须在 diagnostics 里看得见，
            // 否则又会回到「面板齐全、实际没内容」的假象。
            const visualRun = Array.from(visualText || actionText).length;
            if (visualRun < 40) diagnostics.push(`镜头「${beat.title}」画面/动作只有 ${visualRun} 字，写不出可拍的站位/动作/表情，建议补足 60 字以上`);
            if (!String(beat.imagePrompt || "").trim()) diagnostics.push(`镜头「${beat.title}」缺少起幅画面（imagePrompt），首帧构图只能由动作猜测`);
            // 影策 DramaShot 两栏分工：imagePrompt=起幅构图、videoPrompt=带时间码的镜内时序，都要求写。
            if (!String(beat.videoPrompt || "").trim()) diagnostics.push(`镜头「${beat.title}」缺少镜内运动描述（videoPrompt），模型只能自行安排动作时序`);
            if (!String(beat.shotSize || "").trim()) diagnostics.push(`镜头「${beat.title}」未给景别（shotSize），按文字推断，容易出现整集景别单调`);
            sceneShots.push(shot);
            shotScenes.push(sceneLabel);
        });
        order += sceneShots.length;
        shots.push(...sceneShots);
        // 未指定 segmentMode 时保持旧的装箱行为，向后兼容；指定后在循环外走影策真实切段。
        if (!input.segmentMode) {
            segments.push(...planSceneSegments(input.chapterId, scene, sceneShots, clipFrames, diagnostics, mode, fps, authored));
        }
    }

    if (input.segmentMode) {
        segments.push(...planYingceSegments(input, shots, shotScenes, mode, fps, diagnostics));
    }

    if (mode === "Ref2VA" && input.maxReferenceImages !== undefined) {
        const budgeted = splitStoryboardReferenceBudget(shots, segments, input.maxReferenceImages, fps, input.chapterId, input.reserveTailImage);
        if (budgeted.length !== segments.length)
            diagnostics.push(`参考图预算 ${input.maxReferenceImages} 张：${segments.length} 段调整为 ${budgeted.length} 段，镜头顺序、帧数及对白保持不变`);
        segments.splice(0, segments.length, ...budgeted);
    }

    const frameById = new Map(shots.map(shot=>[shot.id,shot.duration_frames]));
    for(const segment of segments) {
        const frames=segment.shot_ids.reduce((sum,id)=>sum+(frameById.get(id)??0),0);
        if(frames>15*fps) throw new Error(`CLIP_DURATION_OUT_OF_RANGE: ${segment.id} ${(frames/fps).toFixed(2)} 秒超过 15 秒上限`);
    }
    const totalFrames = shots.reduce((sum, shot) => sum + shot.duration_frames, 0);
    const totalSeconds = Number((totalFrames / fps).toFixed(3));

    // 影策 episodeSeconds 硬估算：ShotTarget/LineTarget 只做诊断对照，不强改 LLM 产出。
    let episodeTargets: StoryboardPlan["episodeTargets"];
    if (Number.isFinite(input.episodeSeconds) && (input.episodeSeconds ?? 0) > 0) {
        const targetSeconds = Number(input.episodeSeconds);
        const shotTarget = ShotTarget(targetSeconds, resolvedPacing);
        const lineTarget = LineTarget(targetSeconds, resolvedDialogueMode);
        const actualLines = shots.reduce((count, shot) => count + (shot.dialogues?.length ?? Number(!!shot.dialogue)), 0);
        episodeTargets = {
            episodeSeconds: targetSeconds,
            shotTarget,
            lineTarget,
            actualShots: shots.length,
            actualLines,
        };
        diagnostics.push(
            `episodeSeconds=${targetSeconds}s 估算：镜头 ${shotTarget} 镜 / 台词 ${lineTarget} 条；实际 ${shots.length} 镜 / ${actualLines} 条（仅诊断，不改写）`,
        );
        if (shots.length < Math.floor(shotTarget * 0.6)) {
            diagnostics.push(`镜头数明显少于估算：实际 ${shots.length} 镜，估算 ${shotTarget} 镜；可增加镜头或降低单镜时长`);
        }
        if (actualLines < Math.floor(lineTarget * 0.6)) {
            diagnostics.push(`台词数明显少于估算：实际 ${actualLines} 条，估算 ${lineTarget} 条；若原文确有未提取的角色对白请补上，不要用旁白凑数`);
        }
    }

    return {
        shots,
        segments,
        totalFrames,
        totalSeconds,
        diagnostics,
        ...(episodeTargets ? { episodeTargets } : {}),
    };
}

/**
 * Reference-budget partition of each newly authored Clip. Dynamic programming
 * avoids a greedy split stranding a <4s tail. No Shot, frame or dialogue is
 * altered; an unsplittable dense shot/short group is explicitly rejected.
 */
export function splitStoryboardReferenceBudget(shots: PlannedShot[], segments: PlannedSegment[], budget: number, fps: number, chapterId: string, reserveTail = false): PlannedSegment[] {
    if (!Number.isInteger(budget) || budget < 0 || budget > 9) throw new Error("STORYBOARD_REFERENCE_LIMIT: 无效的图片槽位预算");
    const byId = new Map(shots.map(shot => [shot.id, shot]));
    const refsOf = (shot: PlannedShot) => [
        `scene:${shot.sceneEnvironmentId || shot.scene_id}`,
        ...(shot.characters || []).filter(id => !shot.offscreenCharacterIds?.includes(id)).map(id => `character:${id}`),
        ...(shot.propAssetIds || []).map(id => `prop:${id}`),
    ];
    const out: PlannedSegment[] = [];
    let previous: PlannedShot | undefined;
    const sceneOf = (shot:PlannedShot|undefined) => shot?.scene_id;
    for (const segment of segments) {
        if (segment.mode !== "Ref2VA") { out.push(segment);previous=byId.get(segment.shot_ids.at(-1)||"");continue; }
        const group = segment.shot_ids.map(id => byId.get(id));
        if (group.some(shot => !shot)) throw new Error(`STORYBOARD_REFERENCE_LIMIT: ${segment.id} 镜头不存在`);
        const rows = group as PlannedShot[];
        const budgetAt = (start:number) => budget - Number(reserveTail && Boolean(sceneOf(start ? rows[start-1] : previous)) && sceneOf(start ? rows[start-1] : previous) === sceneOf(rows[start]));
        if (new Set(rows.flatMap(refsOf)).size <= budgetAt(0)) { out.push(segment);previous=rows.at(-1);continue; }
        const n = rows.length;
        const best: Array<number[] | undefined> = Array(n + 1);
        best[n] = [];
        for (let i = n - 1; i >= 0; i--) {
            const refs = new Set<string>();
            let frames = 0;
            for (let end = i + 1; end <= n; end++) {
                refsOf(rows[end - 1]).forEach(ref => refs.add(ref));
                frames += rows[end - 1].duration_frames;
                if (refs.size > budgetAt(i) || frames > Math.round(15 * fps)) break;
                if (frames < Math.round(4 * fps) || !best[end]) continue;
                const candidate = [end, ...best[end]!];
                if (!best[i] || candidate.length < best[i]!.length || candidate.length === best[i]!.length && end > best[i]![0]) best[i] = candidate;
            }
        }
        if (!best[0]) throw new Error(`STORYBOARD_REFERENCE_LIMIT: ${segment.id} 有镜头参考过多或无法在 4–15 秒内安全分段（${budget} 张槽位）；未删参考、未改台词`);
        let begin = 0;
        for (const end of best[0]!) {
            const ids = rows.slice(begin, end).map(shot => shot.id);
            out.push({ ...segment, id: stableId("clip", chapterId, segment.id, ids.join(",")), shot_ids: ids });
            begin = end;
        }
        previous=rows.at(-1);
    }
    return out;
}

/**
 * Clip 时长由 Shots 派生，且硬性落在 4–15 秒（编译器校验，越界直接拒）。
 * 切段策略：目标 5 秒一段；没到 4 秒下限就不切（继续装下一镜）；尾段不足 4 秒并入前一段。
 */
/** 只拆未锁定时码的自动分镜。气口也占镜头时间，不能把整段对白硬塞进 15 秒。 */
function splitSpokenBeat(beat: ChapterBeat, rule: DialogueRule, diagnostics: string[]): ChapterBeat[] {
    const line = beat.dialogue?.trim();
    if (beat.timedSource || !line || !beat.speaker?.trim()) return [beat];
    const capacity = Math.floor((15 - rule.pauseMs / 1000) * rule.charsPerSecond);
    const chars = Array.from(line);
    if (chars.length <= capacity || capacity < 1) return [beat];
    const boundaries = new Set<number>();
    let end = 0;
    for (const part of new Intl.Segmenter("zh", { granularity: "word" }).segment(line)) {
        end += Array.from(part.segment).length;
        boundaries.add(end);
    }
    const pieces: ChapterBeat[] = [];
    const min = Math.max(1, Math.ceil((4 - rule.pauseMs / 1000) * rule.charsPerSecond));
    for (let start = 0; start < chars.length;) {
        let cut = Math.min(start + capacity, chars.length);
        if (cut < chars.length) {
            // 尾段也留出最短可拍时间。优先整句、其次短句，最后按词边界切。
            cut = Math.min(cut, chars.length - min);
            let best = 0;
            for (let i = cut; i >= start + min; i--) {
                const rank = /[。！？!?；;]/u.test(chars[i - 1]) ? 3
                    : /[，、,：:]/u.test(chars[i - 1]) ? 2 : boundaries.has(i) ? 1 : 0;
                if (rank > best) { cut = i; best = rank; }
                if (best === 3) break;
            }
        }
        const dialogue = chars.slice(start, cut).join("").trim();
        if (dialogue) {
            // A fitted split cannot replace an original action+speech anchor by
            // the dialogue text. Carry the full anchored evidence once and
            // avoid repeating the entire original passage in every Clip prompt.
            const { sourceAnchor, sourceQuote, ...rest } = beat;
            const derived = sourceAnchor ? (start ? {} : { sourceQuote, sourceAnchor }) : { sourceQuote: dialogue };
            pieces.push({ ...rest, dialogue, ...derived,
                ...(start ? { title: `${beat.title}（续）`, videoPrompt: "承接前镜落幅和说话状态，延续原动作，不重复起手或已说台词。" } : {}) });
        }
        start = cut;
    }
    diagnostics.push(`镜头「${beat.title}」对白超过 H3 单段上限 15s，已按原文拆成 ${pieces.length} 镜`);
    return pieces;
}

function storyboardClipFrames(seconds: number | undefined, fps: number) {
    return Math.max(1, Math.round(Math.max(0.5, seconds ?? DEFAULT_CLIP_SECONDS) * fps));
}

function groupSceneShots(shots: PlannedShot[], clipFrames: number, fps: number) {
    const minClipFrames = Math.round(4 * fps);
    const maxClipFrames = Math.round(15 * fps);
    const groups: Array<{ start: number; end: number; seedEnd: number; frames: number; mergedTailFrames?: number }> = [];
    let start = 0, frames = 0;
    for (const [index, shot] of shots.entries()) {
        const nextFrames = frames + shot.duration_frames;
        if (index > start && (nextFrames > maxClipFrames || nextFrames > clipFrames && frames >= minClipFrames)) {
            groups.push({ start, end: index, seedEnd: index, frames });
            start = index;
            frames = 0;
        }
        frames += shot.duration_frames;
    }
    if (start < shots.length) groups.push({ start, end: shots.length, seedEnd: shots.length, frames });
    const tail = groups.at(-1), previous = groups.at(-2);
    if (tail && previous && tail.frames < minClipFrames && previous.frames + tail.frames <= maxClipFrames) {
        previous.end = tail.end;
        previous.frames += tail.frames;
        previous.mergedTailFrames = tail.frames;
        groups.pop();
    }
    return groups;
}

function planSceneSegments(chapterId: string, scene: ChapterScenePlan, shots: PlannedShot[], clipFrames: number, diagnostics: string[], mode: SegmentExecutionMode, fps: number, authored = false): PlannedSegment[] {
    let groups = groupSceneShots(shots, clipFrames, fps);
    if (authored && groups.some(group => group.frames < 4 * fps || group.frames > 15 * fps)) {
        // Greedy preferred packing can strand a short tail even when another
        // contiguous partition fits (e.g. 4 + 12 + 2 seconds). Preserve all
        // authored Shot windows and choose a feasible partition, or refuse.
        const best: Array<{ cost: number; end: number } | undefined> = Array(shots.length + 1);
        best[shots.length] = { cost: 0, end: shots.length };
        for (let start = shots.length - 1; start >= 0; start--) {
            let frames = 0;
            for (let end = start + 1; end <= shots.length; end++) {
                frames += shots[end - 1].duration_frames;
                if (frames > 15 * fps) break;
                if (frames < 4 * fps || !best[end]) continue;
                const cost = best[end]!.cost + (frames - clipFrames) ** 2;
                if (!best[start] || cost < best[start]!.cost) best[start] = { cost, end };
            }
        }
        if (!best[0]) throw new Error(`CLIP_DURATION_OUT_OF_RANGE: 场次 ${scene.sceneKey || scene.environmentId} 无法按原镜头分为 4–15 秒的段，请调整镜头设计，不自动压缩、补帧或删镜`);
        groups = [];
        for (let start = 0; start < shots.length;) {
            const end = best[start]!.end;
            groups.push({ start, end, seedEnd: end, frames: shots.slice(start, end).reduce((sum, shot) => sum + shot.duration_frames, 0) });
            start = end;
        }
    }
    const mergedTailFrames = groups.at(-1)?.mergedTailFrames;
    if (mergedTailFrames !== undefined)
        diagnostics.push(`末段只有 ${(mergedTailFrames / fps).toFixed(1)} 秒，低于 4 秒下限，已并入前一段`);
    const minClipFrames = Math.round(4 * fps), maxClipFrames = Math.round(15 * fps);
    return groups.map(group => {
        if (group.frames < minClipFrames) diagnostics.push(`Clip ${(group.frames / fps).toFixed(1)} 秒低于 4 秒下限，编译会被拒；请加长镜头或增加镜头数`);
        if (group.frames > maxClipFrames) diagnostics.push(`Clip ${(group.frames / fps).toFixed(1)} 秒超过 15 秒上限，编译会被拒；请拆分镜头`);
        const shot_ids = shots.slice(group.start, group.end).map(shot => shot.id);
        // Recover the original ID after merging a short tail, as before.
        const seed = shot_ids.slice(0, group.seedEnd - group.start).join(",");
        return { id: stableId("clip", chapterId, scene.sceneKey || scene.environmentId, seed), shot_ids, mode };
    });
}

/**
 * 影策真实切段（segmentMode=auto/fixed/range）：整章镜头一次性交给 SegmentShotsForVideo。
 * 模型档位取编译器硬限 4–15 秒，segmentLimits 会把用户设定收紧到该范围（auto 直接取模型上下界）；
 * 段内 3–9 镜、场景切换断开（fixed 除外）、不足下限的段合并、尾段 rebalance 全部由影策纯函数完成。
 */
function planYingceSegments(
    input: ChapterStoryboardInput,
    shots: PlannedShot[],
    shotScenes: string[],
    mode: SegmentExecutionMode,
    fps: number,
    diagnostics: string[],
): PlannedSegment[] {
    // 对齐影策 SegmentLimits：用视频模型的真实单次时长档位（编译器硬限 4–15s，取 15）。
    // 影策 SegmentShotsForVideo 的断开/合并/rebalance 都受 limits.MaxMs 约束，保证段不超上限，
    // 因此不需要人为压低规划上限；之前压到 10s 会让段切得比影策更碎。
    const model: DurationOptions = { Values: [], Min: 4, Max: 15, Step: 1 };
    const positive = (value: number | undefined, fallback: number) =>
        Number.isFinite(value) && (value ?? 0) > 0 ? Number(value) : fallback;
    const fixedSeconds = positive(input.segmentSeconds, positive(input.clipSeconds, DEFAULT_CLIP_SECONDS));
    const limits = segmentLimits({
        SegmentMode: input.segmentMode || SegmentFixed,
        SegmentSeconds: fixedSeconds,
        SegmentMinSeconds: positive(input.segmentMinSeconds, 8),
        SegmentMaxSeconds: positive(input.segmentMaxSeconds, fixedSeconds),
        Pacing: input.pacing,
        Dialogue: input.dialogueMode,
        SpeechRate: input.customDialogueRule?.speechRate,
        LineSeconds: input.customDialogueRule?.lineSeconds,
        LineMaxRunes: input.customDialogueRule?.lineMaxRunes,
        LinePauseMs: input.customDialogueRule?.linePauseMs,
    }, model);

    const durations = shots.map(shot => (shot.duration_frames / fps) * 1000);
    const ranges = SegmentShotsForVideo(shotScenes, durations, limits);
    // 后端硬约束 SCENE_STORYBOARD_SCOPE：一个 Clip 的 shot_ids 不能跨场次。
    // SegmentShotsForVideo 的 fixed 模式刻意不在场景切换处断开，这里按镜头实际归属
    // （scene_id，与 toSceneStoryboardOps 的分组键一致）再切细；auto/range 的场景断开结果不变。
    const segments: PlannedSegment[] = [];
    let index = 0;
    for (const range of ranges) {
        let start = range.Start;
        for (let k = range.Start + 1; k <= range.End; k += 1) {
            if (k === range.End || shots[k].scene_id !== shots[k - 1].scene_id) {
                if (start < k) {
                    const shotIds = shots.slice(start, k).map(shot => shot.id);
                    segments.push({
                        id: stableId("clip", input.chapterId, `yingce-${limits.Mode}-${index}`, shotIds.join(",")),
                        shot_ids: shotIds,
                        mode,
                    });
                    index += 1;
                }
                start = k;
            }
        }
    }

    const minFrames = Math.round(4 * fps);
    const maxFrames = Math.round(15 * fps);
    for (const segment of segments) {
        const frames = segment.shot_ids.reduce((sum, id) => sum + (shots.find(shot => shot.id === id)?.duration_frames ?? 0), 0);
        if (frames < minFrames) diagnostics.push(`剧情段 ${(frames / fps).toFixed(1)} 秒低于 4 秒下限，编译会被拒；请加长镜头或增加镜头数`);
        if (frames > maxFrames) diagnostics.push(`剧情段 ${(frames / fps).toFixed(1)} 秒超过 15 秒上限，编译会被拒；请拆分镜头`);
    }
    const covered = new Set(segments.flatMap(segment => segment.shot_ids));
    if (covered.size !== shots.length) diagnostics.push("影策切段的 Clip 未完整覆盖镜头");
    return segments;
}

/** 按场次拆成 `replace_director_scene_storyboard` 的 op 载荷，一场一次提交。 */
export function toSceneStoryboardOps(plan: StoryboardPlan, environmentOfScene: Map<string, string>) {
    const ops: Array<{ type: "replace_director_scene_storyboard"; sceneId: string; shots: Array<Record<string, unknown>>; segments: Array<Record<string, unknown>>; shotInputs: Record<string, unknown>; utterances?: Array<Record<string, unknown>> }> = [];
    const byScene = new Map<string, PlannedShot[]>();
    for (const shot of plan.shots) {
        const rows = byScene.get(shot.scene_id) || [];
        rows.push(shot);
        byScene.set(shot.scene_id, rows);
    }
    for (const [environmentId, shots] of byScene) {
        const sceneId = environmentOfScene.get(environmentId) || environmentId;
        const shotIds = new Set(shots.map(shot => shot.id));
        // Keep each line's real local timing and voiceover evidence in the
        // same canonical scene edit. Empty authored lines explicitly clear
        // prior dialogue of this occurrence; they do not create utterances.
        const speech = new Map(shots.filter(shot => shot.authoredDialogues !== undefined).map(shot => [shot.id,
            shot.authoredDialogues!.map((line, index) => ({
                id: `UTT:${shot.id}:${index + 1}`, speakerName: line.speaker, text: line.text,
                voiceover: line.voiceover ?? false, ...(line.delivery ? { delivery: line.delivery } : {}),
                start: { shotId: shot.id, localFrame: line.localStartFrame }, end: { shotId: shot.id, localFrame: line.localEndFrame },
            }))]));
        ops.push({
            type: "replace_director_scene_storyboard",
            sceneId,
            ...(speech.size ? { utterances: [...speech.values()].flat() } : {}),
            // start_frame / end_frame 一律不出现：v2 由 duration_frames 派生帧窗。
            shots: shots.map(shot => ({
                id: shot.id,
                // 后端按 source_scene_id 把镜头归属到剧本场次；缺了它，带 beat_ids 的场次会
                // 因无法映射而整批拒绝（SCENE_STORYBOARD_SHOTS），台词自然也落不了库。
                source_scene_id: sceneId,
                scene_id: shot.scene_id,
                timeline_id: shot.timeline_id,
                story_order: shot.story_order,
                title: shot.title,
                visual: shot.visual,
                camera: shot.camera,
                duration_frames: shot.duration_frames,
                // 台词必须跟着镜头落库，否则对白逐字核查拿不到任何镜头台词。
                // 契约白名单字段是复数 dialogues，结构 Array<{speaker,text}>（与 demand-beats 一致）。
                ...(shot.dialogues?.length
                    ? { dialogues: shot.dialogues.map(({ speaker, text }) => ({ speaker, text })) }
                    : shot.dialogue ? { dialogues: [{ speaker: shot.dialogue.speaker, text: shot.dialogue.text }] } : {}),
                // shot.characters 是 shot 级白名单字段（production-contract.ts）；非空才写。
                ...(speech.has(shot.id) ? { characters: shot.characters, offscreen_character_ids: shot.offscreenCharacterIds || [], referenceAuthority: "explicit" }
                    : shot.characters?.length ? { characters: shot.characters } : {}),
                ...(shot.offscreenCharacterIds ? { offscreen_character_ids: shot.offscreenCharacterIds } : {}),
                ...(shot.hermesReferenceTraceMode ? { hermesReferenceTraceMode: shot.hermesReferenceTraceMode } : {}),
                ...(shot.hermesCharacterNames ? { hermesCharacterNames: shot.hermesCharacterNames } : {}),
                ...(shot.hermesPropNames ? { hermesPropNames: shot.hermesPropNames } : {}),
                ...(shot.hermesSceneName ? { hermesSceneName: shot.hermesSceneName } : {}),
                // 分镜可拍性字段（影策 shot 级标注）：只在模型真的给了内容时才写，
                // 不塞空串占位——空字段会让面板显示「有值」却读不出东西。
                ...(shot.action ? { action: shot.action } : {}),
                ...(shot.imagePrompt ? { imagePrompt: shot.imagePrompt } : {}),
                ...(shot.videoPrompt ? { videoPrompt: shot.videoPrompt } : {}),
                ...(shot.sourceQuote ? { sourceQuote: shot.sourceQuote } : {}),
                ...(shot.sourceAnchor ? { sourceAnchor: shot.sourceAnchor } : {}),
                ...(shot.audio !== undefined ? { audio: shot.audio } : {}),
                ...(speech.has(shot.id) ? { utterance_refs: speech.get(shot.id)!.map(line => ({
                    utteranceId: line.id, role: "speaker", localStartFrame: line.start.localFrame,
                    localEndFrame: line.end.localFrame, textStart: 0, textEnd: Array.from(line.text).length,
                })) } : {}),
            })),
            segments: plan.segments
                .filter(segment => segment.shot_ids.some(id => shotIds.has(id)))
                .map(segment => {
                    // 段时长 = 段内镜头帧数之和 ÷ fps（秒）。h3-run 用 segment.duration 决定生成秒数；
                    // 缺这个字段会落到兜底 5 秒，导致所有段一律 5 秒。
                    // fps 不在 plan 字段里，用 totalFrames/totalSeconds 反推（两者都在 plan 上），取不到按 24 兜底。
                    const inferredFps = Number(plan.totalSeconds) > 0
                        ? Number(plan.totalFrames) / Number(plan.totalSeconds) : 24;
                    const fps = Number.isFinite(inferredFps) && inferredFps > 0 ? inferredFps : 24;
                    const frames = plan.shots
                        .filter(shot => segment.shot_ids.includes(shot.id))
                        .reduce((sum, shot) => sum + Number(shot.duration_frames || 0), 0);
                    return {
                        id: segment.id,
                        shot_ids: segment.shot_ids,
                        mode: segment.mode,
                        ...(frames > 0 ? { duration: Number((frames / fps).toFixed(3)) } : {}),
                    };
                }),
            // 后端要求 shotInputs 精确覆盖本场每个镜头（键集合 === 镜头 ID 集合），空对象会被拒。
            // assetIds 只放在 shotInputs（合法位置），绝不塞进 shot；无道具留空数组。
            shotInputs: Object.fromEntries(shots.map(shot => [shot.id, {
                keyframePolicy: "none",
                assetIds: shot.propAssetIds ?? [],
                ...(shot.sceneEnvironmentId ? { sceneAssetId: shot.sceneEnvironmentId } : {}),
            }])),
        });
    }
    return ops;
}
