/**
 * 成片预览的逐镜修改意见：持久化在 draft.director.workflow.finalReviewNotes。
 *
 * 不写进 source.shots[]：那边是严格白名单且参与 sourceHash，写批注会把已合成的成片误标过期。
 * workflow 是 passthrough + 浅合并，用 set_director_workflow 就能落库，不改后端合同。
 */
import type { FinalPreviewShot } from "./studio-final-preview";

export type FinalReviewNote = {
    /** 与 FinalPreviewShot.key 对应，用于回填输入框。 */
    shotId: string;
    /** 展示用的本集镜号；回填和导演核销使用稳定镜 key。 */
    no: number;
    text: string;
    at: string;
    /**
     * 写这条意见时该镜所在段视频的身份（generationLogId 优先，回退 storageKey）。
     * 段视频重新生成后身份会变，这条意见即视为过期：不再回填，并在落库时清掉。
     * 缺省（老数据）表示写入时没有视频信息，无法判定，按有效处理。
     */
    videoKey?: string;
};

/** 解析后的意见条目：文本 + 写入时的视频身份 + 写入时间（清理旧意见时保留原时间）。 */
export type ReviewNoteEntry = { text: string; videoKey: string; at: string };

export const FINAL_REVIEW_NOTES_KEY = "finalReviewNotes";

/** 从 workflow 原始值解析「镜 key → 意见」；脏数据一律忽略，不编造。 */
export function parseReviewNotes(raw: unknown): Record<string, ReviewNoteEntry> {
    const result: Record<string, ReviewNoteEntry> = {};
    if (!Array.isArray(raw)) return result;
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.shotId !== "string" || !row.shotId || typeof row.text !== "string") continue;
        if (!row.text.trim()) continue;
        result[row.shotId] = {
            text: row.text,
            videoKey: typeof row.videoKey === "string" ? row.videoKey : "",
            at: typeof row.at === "string" ? row.at : "",
        };
    }
    return result;
}

/** 从 workflow 原始值建「镜 key → 意见」文本索引；脏数据一律忽略，不编造。 */
export function reviewNotesByShot(raw: unknown): Record<string, string> {
    const entries = parseReviewNotes(raw);
    return Object.fromEntries(Object.entries(entries).map(([shotId, entry]) => [shotId, entry.text]));
}

/**
 * 视频身份变了 = 这条意见针对的画面已经不存在：只留仍然对得上当前段视频的意见。
 *
 * 判定口径：
 * - 意见记录了 videoKey、当前镜头也有 videoKey，且两者不同 → 过期（stale）。
 * - 任一侧缺 videoKey（老数据 / 该段还没出片）→ 不判定，按有效处理，绝不凭空清空。
 * - 镜头已不在当前时间轴（被删/改稿）→ 不在这里判过期，保持原有「只有当前镜的意见生效」逻辑。
 */
export function activeReviewNotes(
    entries: Readonly<Record<string, ReviewNoteEntry>>,
    shots: readonly FinalPreviewShot[],
): { active: Record<string, ReviewNoteEntry>; staleIds: string[] } {
    const currentVideoKey = new Map(shots.map((shot) => [shot.key, shot.videoKey]));
    const active: Record<string, ReviewNoteEntry> = {};
    const staleIds: string[] = [];
    for (const [shotId, entry] of Object.entries(entries)) {
        const now = currentVideoKey.get(shotId);
        if (now !== undefined && entry.videoKey && now && entry.videoKey !== now) {
            staleIds.push(shotId);
            continue;
        }
        active[shotId] = entry;
    }
    return { active, staleIds };
}

/**
 * 收集当前所有非空意见：trim、丢弃空白、同一镜只留一条，按镜号升序。
 * at 由调用方给统一时间，避免每次输入产生不同时间戳。
 * videoKeys 是输入时的视频身份（镜 key → videoKey）；缺省则按当前镜头身份记录。
 */
export function collectReviewNotes(
    shots: readonly FinalPreviewShot[],
    drafts: Readonly<Record<string, string>>,
    at: string,
    videoKeys: Readonly<Record<string, string>> = {},
): FinalReviewNote[] {
    return shots
        .map((shot) => ({ shot, text: String(drafts[shot.key] ?? "").trim() }))
        .filter((row) => row.text.length > 0)
        .map((row) => {
            const note: FinalReviewNote = { shotId: row.shot.key, no: row.shot.no, text: row.text, at };
            const videoKey = String(videoKeys[row.shot.key] ?? "") || row.shot.videoKey;
            if (videoKey) note.videoKey = videoKey;
            return note;
        })
        .sort((a, b) => a.no - b.no);
}

/** 交回导演的 focus 段落：逐镜列清楚，并明确要求直接改制作稿而不是只回建议。 */
export function formatReviewFocus(notes: readonly FinalReviewNote[]): string {
    if (!notes.length) return "";
    const lines = notes.map((note) => `第 ${note.no} 镜：${note.text}`).join("\n");
    return `【成片逐镜修改意见】共 ${notes.length} 条\n${lines}\n请逐条核对，能直接改的用 drama_* 工具写回制作稿；不要只回建议。某镜写回成功后该镜意见会被系统自动核销，未处理的保留为待办，不要手工改写 finalReviewNotes。`;
}
