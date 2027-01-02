import { validateH3SixSectionPrompt, validH3Condensation } from "@basketikun/canvas-agent/drama/segment-writer";

/**
 * 段提示词写回画布的 patch 构造与阶段错误（手动保存与 LLM 撰写共用同一条链）。
 *
 * 合法字段以 canvas-agent edit-validation 的 Clip 白名单为准：只有 prompt/promptCustom/promptSourceHash。
 * 影策双轨的「模型稿」不落画布段字段——它没有合法落点，硬写 basePrompt 会被后端 400 整批拒绝
 * （2026-12-11 第4集 1-4 段实测：模型已 succeeded，写回被 INVALID_CLIP_FIELD 拒，前端误报撰写失败）。
 * 模型稿的唯一恢复手段是重新撰写（custom=false 时 prompt 即模型稿）；promptCustom=true 即手写改写标记。
 */
export function buildSegmentPromptPatch(promptText: string, custom: boolean, promptSourceHash?: string): Record<string, unknown> {
    const patch: Record<string, unknown> = { prompt: promptText, promptCustom: custom };
    const hash = String(promptSourceHash || "").trim();
    if (hash) patch.promptSourceHash = hash;
    return patch;
}

/** LLM 撰写成稿的六段完整性闸：缺段或含 *_placeholder 字面即抛错，禁止把残稿当成功写回（手动保存不限此闸）。 */
export function assertCompleteH3SixSectionPrompt(promptText: string): string {
    const result = validateH3SixSectionPrompt(promptText);
    if (!result.ok) throw new Error(`${result.error}；已保留当前段落原提示词，请重新撰写`);
    return promptText;
}

/**
 * 手动保存/恢复模型版本的前置六段闸：仅当该段当前正文已经是六段式（含 subject_definitions:）时启用，
 * 新正文必须六段完整；草稿自由文本段（当前正文非六段式）不拦。与后端直写 ops 同判据
 * （validateH3SixSectionPrompt 单点），错误文案带 code 前缀供上层识别。
 * 调用方应在保存入口调用；抛错时保留编辑框原文、不写画布。
 */
export function assertManualSaveSixSectionPrompt(currentPromptText: string, nextPromptText: string): string {
    if (!/^subject_definitions:/m.test(String(currentPromptText || ""))) return nextPromptText;
    const result = validateH3SixSectionPrompt(nextPromptText);
    if (!result.ok) {
        throw Object.assign(
            new Error(`${result.error}；本段当前正文是六段式，手动保存的新正文必须六段完整，已保留编辑框原文、未写画布`),
            { code: "PROMPT_INCOMPLETE_H3_SIX_SECTION", missing: result.missing, placeholders: result.placeholders },
        );
    }
    return nextPromptText;
}

export type SegmentPromptWrite = { promptWriteTaskId: string; sourceHash: string };

/** A failed, incomplete or longer optional condensation does not replace the validated draft. */
export function selectCondensedSegmentPrompt(original: string, candidate: string): string {
    return Array.from(candidate).length < Array.from(original).length && validH3Condensation(original, candidate)
        ? candidate : original;
}

/** 写回失败的阶段标记：模型已成功、正文已拿到，仅画布 ops 被拒。错误文案点明阶段，正文可直接重试写回。 */
export class SegmentPromptWritebackError extends Error {
    readonly stage = "writeback" as const;
    /** 已撰写成功的正文：写回失败时不丢弃，调用方可据此重试写回而不必重调模型。 */
    readonly promptText: string;
    constructor(cause: unknown, promptText = "", readonly write?: SegmentPromptWrite) {
        super(`提示词已撰写成功，但写回画布失败：${cause instanceof Error ? cause.message : String(cause || "")}（正文未丢失，可直接重试写回，无需重新调用模型）`);
        this.name = "SegmentPromptWritebackError";
        this.promptText = promptText;
    }
}

export function isSegmentPromptWritebackError(error: unknown): error is SegmentPromptWritebackError {
    return error instanceof SegmentPromptWritebackError
        || Boolean(error && typeof error === "object" && (error as { stage?: unknown }).stage === "writeback" && (error as { name?: unknown }).name === "SegmentPromptWritebackError");
}

/** 失败阶段文案：写回失败与模型失败分开点名，段卡 detail 与 toast 共用。 */
export function segmentPromptFailureLabel(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error || "");
    if (!text) return "撰写失败";
    return isSegmentPromptWritebackError(error) ? `写回失败：${text}` : text.startsWith("提示词已撰写成功") ? text : `撰写失败：${text}`;
}

/**
 * 写回失败时正文的留存策略：能拿到正文就返回 {segmentId, promptText} 供「重试写回」，
 * 拿不到（手动保存失败由编辑框保留原文）返回 null。重试写回不重新调用模型。
 */
export function segmentPromptWritebackRetry(error: unknown, segmentId: string): { segmentId: string; promptText: string; write?: SegmentPromptWrite } | null {
    if (isSegmentPromptWritebackError(error) && error.promptText.trim()) {
        return { segmentId, promptText: error.promptText, ...(error.write ? { write: error.write } : {}) };
    }
    return null;
}


/** A revision can advance for unrelated work. Only reject when the actual edited text changed;
 * the subsequent strict canvas operation guards the window between this comparison and commit. */
export class StudioPromptConflict extends Error {
    constructor(readonly current: string) { super("本段提示词已被修改，编辑框中的内容尚未保存"); }
}
export function assertStudioPromptBaseline(baseline: string | undefined, current: string) {
    if (baseline === undefined || baseline !== current) throw new StudioPromptConflict(current);
}
