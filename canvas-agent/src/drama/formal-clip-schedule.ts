/** Validate only explicit shot structure, never infer a new Shot from action, dialogue or an image reference. */
type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.filter(row => row && typeof row === "object") : [];
const stamp = String.raw`(?:\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)`;
const unit = String.raw`(?:[ \t]*(?:seconds?|secs?|s\b|秒))?`;
const range = new RegExp(`^[\\s(（\\[]*(?:covering\\s+)?(${stamp})${unit}\\s*(?:[-–—~～]|to)\\s*(${stamp})${unit}`, "i");
const entry = new RegExp(`^\\s*At\\s+(${stamp})${unit}\\s*[,，:]\\s*`, "i");
// A timestamp on a performance cue ("At 2s, she looks up") is not a cut.
const transition = String.raw`(?:(?:the (?:camera|shot|image) )?(?:hard[- ]cuts?|cuts?|cross[- ]dissolves?|fades? (?:in|out)))`;
const explicitCut = new RegExp(`\\b(?:at\\s+(${stamp})${unit}\\s*[,，:]?\\s*${transition}\\b|${transition}\\s+at\\s+(${stamp})${unit})`, "gi");
const seconds = (value: string) => {
    const parts = value.split(":").map(Number);
    return parts.length === 1 ? parts[0] : parts[1] < 60 ? parts[0] * 60 + parts[1] : NaN;
};

export type ClipScheduleIssue = { code: "CLIP_SHOT_SCHEDULE_MISMATCH"; message: string };

/** The only timeline is the current formal segment's ordered shot_ids, with local frame boundaries.
 *  Return no issue for genuinely unstructured prose and for non-production Clips. Never rewrite text. */
export function formalClipScheduleIssue(source: Row | undefined, segmentId: string, prompt: string): ClipScheduleIssue | undefined {
    const segment = rows(source?.segments).find(s => s.id === segmentId);
    if (!source || !Array.isArray(segment?.shot_ids) || !segment.shot_ids.length) return;
    const ids = segment.shot_ids;
    const detail = /^(?:detailed_description|integrated_multimodal_description):[ \t]*/im.exec(prompt);
    // Exclude other sections (including standalone references in retention/soundscape) and spoken literals.
    const body = (detail ? prompt.slice(detail.index + detail[0].length).split(/^(?:overall_soundscape|non_diegetic_music|subject_definitions|summary|retention_analysis):/im, 1)[0]
        : /^(?:subject_definitions|summary|retention_analysis):/m.test(prompt) ? "" : prompt)
        .replace(/<d\b[^>]*>[\s\S]*?<\/d>/gi, " ");
    const headers = [...body.matchAll(/^[ \t]*(?:\[Shot[ \t]+(\d+)\]|Shot[ \t]+(\d+)(?:[ \t]*[:：–—]|(?=[ \t]*[（(]|[ \t]+\d)))[ \t]*/gim)];
    const cuts = [...body.matchAll(explicitCut)];
    if (!headers.length && !cuts.length) return;
    const issue = (detail: string): ClipScheduleIssue => ({ code: "CLIP_SHOT_SCHEDULE_MISMATCH",
        message: `CLIP_SHOT_SCHEDULE_MISMATCH: ${segmentId} 的正式分镜为 ${ids.length} 镜；${detail}。请修正正文，若确需改分镜请先编辑正式镜头表` });
    if (headers.length && (headers.length !== ids.length || headers.some((h, i) => Number(h[1] ?? h[2]) !== i + 1))) {
        return issue(`正文镜头标题为 [${headers.map(h => h[1] ?? h[2]).join(", ")}]，须依次对应 Shot 1 至 ${ids.length}`);
    }
    const byId = new Map(rows(source.shots).map(s => [s.id, s]));
    const fps = Number(source.fps_num ?? 24) / Number(source.fps_den ?? 1);
    const frames = [0];
    for (const id of ids) {
        const shot = byId.get(id);
        const duration = Number(shot?.duration_frames ?? (Number(shot?.end_frame) - Number(shot?.start_frame)));
        frames.push(frames.at(-1)! + duration);
    }
    // Decimal H3 timestamps are compared at the source frame rate (e.g. 00:01.001 at 24000/1001).
    const frameAt = (time: string) => Math.round(seconds(time) * fps);
    const check = (time: string, boundary: number) => {
        const expected = frames[boundary];
        if (!(fps > 0 && Number.isFinite(fps) && Number.isSafeInteger(expected)))
            return issue("源稿缺少可核对的帧率或时长帧，无法验证正文时间码");
        if (frameAt(time) !== expected) return issue(`正文时间 ${time} 与正式边界 ${Number((expected / fps).toFixed(3))} 秒（第 ${expected} 帧）不符`);
    };
    for (const [i, h] of headers.entries()) {
        const content = body.slice(h.index + h[0].length, headers[i + 1]?.index ?? body.length).trimStart();
        const at = entry.exec(content);
        const span = range.exec(at ? content.slice(at[0].length) : content);
        if (at && (span || /^(?:the (?:shot|image|camera) (?:continues|(?:hard[- ])?cuts?|cross[- ]dissolves?|fades?)|(?:hard[- ])?cut\b)/i.test(content.slice(at[0].length)))) { const error = check(at[1], i); if (error) return error; }
        if (span) { const error = check(span[1], i) || check(span[2], i + 1); if (error) return error; }
    }
    if (!headers.length && cuts.length !== ids.length - 1) return issue(`正文有 ${cuts.length} 个定时切镜，应为 ${ids.length - 1} 个`);
    let nextCut = 1;
    for (const cut of cuts) {
        const raw = cut[1] ?? cut[2];
        // With headings, explicit cut instructions may be optional. Any declared cut
        // must be an actual interior boundary, in order and adjacent to its shot.
        let boundary = nextCut;
        if (headers.length) {
            const frame = frameAt(raw);
            boundary = frames.indexOf(frame, nextCut);
            const following = headers.findIndex(h => h.index > cut.index);
            const shot = following < 0 ? headers.length - 1 : following - 1;
            if (boundary < 1 || boundary >= ids.length || !(boundary === shot || boundary === shot + 1)) {
                return issue(`正文切镜时间 ${raw} 不是该镜相邻且有序的正式切点（正式切点：${frames.slice(1, -1).map(f => Number((f / fps).toFixed(3))).join("、") || "无"} 秒）`);
            }
        }
        const error = check(raw, boundary);
        if (error) return error;
        nextCut = boundary + 1;
    }
}
