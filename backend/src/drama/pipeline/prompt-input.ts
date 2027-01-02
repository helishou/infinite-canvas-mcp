import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import { hasExecutableH3Prompt } from "../canvas-inputs.js";

/**
 * 出片前预检（对齐影策 submitSegmentVideo 的 PromptSeconds/UnknownReferences 校验）：
 * 只报真问题——提示词还是空的、或存在既无 storageKey/url 又无 assetId 的启用参考绑定。
 * 时长不在此处硬拦：本地提示词阶段不写 promptSeconds，拿请求秒数当真值会误杀正常出片。
 */
export function segmentVideoPreflight(segment: Record<string, any> | null | undefined): { code: string; message: string } | null {
    if(segment?.archived===true)return {code:"CLIP_ARCHIVED",message:"段已归档，请先取消归档"};
    const prompt = typeof segment?.prompt === "string" ? segment.prompt.trim() : "";
    if (!hasExecutableH3Prompt(prompt)) return { code: "SEGMENT_PROMPT_EMPTY", message: "本段视频提示词为空，请在制作台撰写或保存本段提示词后再生成" };
    if (segment?.productionClipProjection?.targetId && /^subject_definitions:/mi.test(prompt) && !validateH3SixSectionPrompt(prompt).ok) {
        return { code: "SEGMENT_PROMPT_EMPTY", message: "本段视频提示词尚未写完整，请在制作台撰写或保存本段提示词后再生成" };
    }
    const bindings = Array.isArray(segment?.referenceBindings) ? segment.referenceBindings as Array<Record<string, any>> : [];
    const unknown = bindings.filter(binding => {
        if (!binding || binding.enabled === false) return false;
        // id 只是绑定槽位标识，不是媒体身份；只有 storageKey/url/assetId 才能证明这条引用可解析。
        const identity = [binding.storageKey, binding.url, binding.assetId, binding.subjectId, binding.groupId]
            .map(value => typeof value === "string" ? value.trim() : "").join("");
        return !identity;
    });
    if (unknown.length) return { code: "SEGMENT_UNKNOWN_REFERENCES", message: `本段有 ${unknown.length} 条无法解析的参考绑定，请修正本段参考图后再生成` };
    return null;
}

/** Current formal targets only; a missing/ambiguous projection is never ready. */
export type PromptInput = {
    projectId: string;
    nodeId?: string;
    clipId?: string;
    issue: ReturnType<typeof segmentVideoPreflight>;
    activeWriter: boolean;
    hasSavedPrompt?: boolean;
    promptStatus?: string;
    contentFingerprint?: string;
    executionFingerprint?: string;
};
export type PromptInputs = ReadonlyMap<string, PromptInput>;
