/** Validate only explicit shot structure, never infer a new Shot from action, dialogue or an image reference. */
type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.filter(row => row && typeof row === "object") : [];
const stamp = String.raw`(?:\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)`;
const unit = String.raw`(?:[ \t]*(?:seconds?|secs?|s\b|秒))?`;
const range = new RegExp(`^[\\s(（\\[]*(?:(?:covering|from)\\s+)?(${stamp})${unit}\\s*(?:[-–—~～]|to)\\s*(${stamp})${unit}`, "i");
const entry = new RegExp(`^\\s*At\\s+(${stamp})${unit}\\s*[,，:]\\s*`, "i");
// A timestamp on a performance cue ("At 2s, she looks up") is not a cut.
const transition = String.raw`(?:(?:the (?:camera|shot|image) )?(?:hard[- ]cuts?|cuts?|cross[- ]dissolves?|fades? (?:in|out)))`;
const explicitCut = new RegExp(`\\b(?:at\\s+(${stamp})${unit}\\s*[,，:]?\\s*${transition}\\b|${transition}\\s+at\\s+(${stamp})${unit})`, "gi");
const shotHeader = /^[ \t]*(?:\[Shot[ \t]+(\d+)\]|Shot[ \t]+(\d+)(?:[ \t]*[:：–—]|(?=[ \t]*[（(]|[ \t]+\d)))[ \t]*/gim;
const seconds = (value: string) => {
    const parts = value.split(":").map(Number);
    return parts.length === 1 ? parts[0] : parts[1] < 60 ? parts[0] * 60 + parts[1] : NaN;
};

export type ClipScheduleIssue = { code: "CLIP_SHOT_SCHEDULE_MISMATCH"; message: string };

/** The only timeline is the current formal segment's ordered shot_ids, with local frame boundaries.
 *  Return no issue for genuinely unstructured prose and for non-production Clips. Never rewrite text. */
export function formalClipScheduleIssue(source: Row | undefined, segmentId: string, prompt: string): ClipScheduleIssue | undefined {
    return checkSchedule(source, segmentId, prompt);
}

/** Only for AI authoring/recovery. Index the model's in-shot prose by its declared slot,
 * and inject the frame-derived local window. Never infer membership from prose, or fix a
 * contradictory legacy header by silently moving content to a different shot. */
export function renderWriterClipSchedule(source: Row | undefined, segmentId: string, prompt: string): string {
    const insertions: Array<{ offset: number; text: string }> = [];
    const problem = checkSchedule(source, segmentId, prompt, insertions);
    if (problem) throw Object.assign(new Error(problem.message), problem);
    for (const { offset, text } of insertions.reverse()) prompt = prompt.slice(0, offset) + text + prompt.slice(offset);
    return prompt;
}

function checkSchedule(source: Row | undefined, segmentId: string, prompt: string, insertions?: Array<{ offset: number; text: string }>): ClipScheduleIssue | undefined {
    const segment = rows(source?.segments).find(s => s.id === segmentId);
    if (!source || !Array.isArray(segment?.shot_ids) || !segment.shot_ids.length) return;
    const ids = segment.shot_ids;
    // Keep original UTF-16 offsets for inserting headings without touching even multiline dialogue.
    const masked = prompt.replace(/<d\b[^>]*>[\s\S]*?<\/d>/gi, text => "x".repeat(text.length));
    const detail = /^(?:detailed_description|integrated_multimodal_description):[ \t]*/im.exec(masked);
    // Exclude other sections (including standalone references in retention/soundscape) and spoken literals.
    const bodyStart = detail ? detail.index + detail[0].length : 0;
    const body = detail ? masked.slice(bodyStart).split(/^(?:overall_soundscape|non_diegetic_music|subject_definitions|summary|retention_analysis):/im, 1)[0]
        : /^(?:subject_definitions|summary|retention_analysis):/m.test(masked) ? "" : masked;
    const headers = [...body.matchAll(shotHeader)];
    const cuts = [...body.matchAll(explicitCut)];
    const issue = (detail: string): ClipScheduleIssue => ({ code: "CLIP_SHOT_SCHEDULE_MISMATCH",
        message: `CLIP_SHOT_SCHEDULE_MISMATCH: ${segmentId} 的正式分镜为 ${ids.length} 镜；${detail}。请修正正文，若确需改分镜请先编辑正式镜头表` });
    if (insertions && !headers.length && ids.length > 1) return issue("AI 正文缺少逐镜内容块，不能把整段散文猜配到不同镜头");
    const singleBody = insertions && !headers.length && ids.length === 1 && detail;
    if (!headers.length && !cuts.length && !singleBody) return;
    if (headers.length && (headers.length !== ids.length || headers.some((h, i) => Number(h[1] ?? h[2]) !== i + 1))) {
        return issue(`正文镜头标题为 [${headers.map(h => h[1] ?? h[2]).join(", ")}]，须依次对应 Shot 1 至 ${ids.length}`);
    }
    const byId = new Map(rows(source.shots).map(s => [s.id, s]));
    const fps = Number(source.fps_num ?? 24) / Number(source.fps_den ?? 1);
    const frames = [0];
    for (const id of ids) {
        const shot = byId.get(id);
        const duration = Number(shot?.duration_frames ?? (Number(shot?.end_frame) - Number(shot?.start_frame)));
        if (insertions && (!Number.isSafeInteger(duration) || duration <= 0 || !(fps > 0 && Number.isFinite(fps))))
            return issue("源稿缺少可核对的帧率或时长帧，无法为正文生成镜头时间码");
        frames.push(frames.at(-1)! + duration);
    }
    // Decimal H3 timestamps are compared at the source frame rate (e.g. 00:01.001 at 24000/1001).
    // 秒数写到 3 位小数时，片尾 7.833 与 7.792 只差一帧（188 vs 187），属总时长进位：
    // 片尾边界容差 1 帧，内部切点仍逐帧精确，否则提示词写回会被一帧的进位挡住。
    const frameAt = (time: string) => Math.round(seconds(time) * fps);
    const check = (time: string, boundary: number) => {
        const expected = frames[boundary];
        if (!(fps > 0 && Number.isFinite(fps) && Number.isSafeInteger(expected)))
            return issue("源稿缺少可核对的帧率或时长帧，无法验证正文时间码");
        // 片尾边界容差 1 帧：7.833 与 7.792 只差一帧（188 vs 187），属总时长进位；内部切点仍逐帧精确。
        const tolerance = boundary === frames.length - 1 ? 1 : 0;
        if (Math.abs(frameAt(time) - expected) > tolerance) return issue(`正文时间 ${time} 与正式边界 ${Number((expected / fps).toFixed(3))} 秒（第 ${expected} 帧）不符`);
    };
    // A single unlabelled body has exactly one owner. For multiple shots we cannot
    // safely reconstruct where one performance ends and the next begins.
    if (singleBody && body.trim()) insertions!.push({
        offset: bodyStart + body.length - body.trimStart().length,
        text: `[Shot 1] 0–${Number((frames[1] / fps).toFixed(3))}s — `,
    });
    for (const [i, h] of headers.entries()) {
        const content = body.slice(h.index + h[0].length, headers[i + 1]?.index ?? body.length).trimStart();
        // A bracketed heading may use a colon or em dash before its range.
        const afterLabel = content.replace(/^[:：–—]\s*/, "");
        const at = entry.exec(afterLabel);
        const afterEntry = at ? afterLabel.slice(at[0].length) : afterLabel;
        const span = range.exec(afterEntry);
        const shotText = span ? afterEntry.slice(span[0].length) : afterLabel;
        if (insertions && !shotText.replace(/^[\s:：—–,，.。;；)）\] -]+/, "")) return issue(`Shot ${i + 1} 缺少镜内正文`);
        if (at && (span || /^(?:the (?:shot|image|camera) (?:continues|(?:hard[- ])?cuts?|cross[- ]dissolves?|fades?)|(?:hard[- ])?cut\b)/i.test(afterLabel.slice(at[0].length)))) { const error = check(at[1], i); if (error) return error; }
        if (span) { const error = check(span[1], i) || check(span[2], i + 1); if (error) return error; }
        else if (insertions) {
            // Insert immediately after the heading, before any spoken literal (masked above).
            const label = h[0].trimEnd();
            insertions.push({ offset: bodyStart + h.index + label.length,
                text: ` ${Number((frames[i] / fps).toFixed(3))}–${Number((frames[i + 1] / fps).toFixed(3))}s —` });
        }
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

/** Deterministic timing projection for authored prompts: move only the formal shot
 *  boundary timecodes in headings (and declared cuts that repeat them) onto the current
 *  Shot durations. Sentence prose, in-shot action timings and spoken text stay untouched.
 *  Returns undefined when the prompt already matches, cannot be mapped safely, or still
 *  fails the formal schedule check afterwards. */
export function resyncClipPromptSchedule(source: Row | undefined, segmentId: string, prompt: string): string | undefined {
    const segment = rows(source?.segments).find(s => s.id === segmentId);
    if (!source || typeof prompt !== "string" || !prompt || !Array.isArray(segment?.shot_ids) || !segment.shot_ids.length) return undefined;
    const fps = Number(source.fps_num ?? 24) / Number(source.fps_den ?? 1);
    if (!(fps > 0 && Number.isFinite(fps))) return undefined;
    const byId = new Map(rows(source.shots).map(s => [String(s.id), s]));
    const frames = [0];
    for (const rawId of segment.shot_ids) {
        const shot = byId.get(String(rawId));
        const duration = Number(shot?.duration_frames ?? (Number(shot?.end_frame) - Number(shot?.start_frame)));
        if (!Number.isSafeInteger(duration) || duration <= 0) return undefined;
        frames.push(frames[frames.length - 1] + duration);
    }
    const headers = [...prompt.matchAll(shotHeader)];
    if (headers.length !== segment.shot_ids.length) return undefined;
    const format = (frame: number, sample: string) => {
        const decimals = (sample.split(".")[1] || "").length;
        const value = frame / fps;
        if (!sample.includes(":")) return value.toFixed(decimals);
        const rounded = Number(value.toFixed(decimals));
        const minutes = Math.floor(rounded / 60);
        const secondsText = (rounded - minutes * 60).toFixed(decimals);
        return `${String(minutes).padStart(2, "0")}:${secondsText.padStart(decimals ? 3 + decimals : 2, "0")}`;
    };
    const edits: Array<{ start: number; end: number; text: string }> = [];
    const boundaries = new Map<number, number>();
    const addToken = (start: number, token: string, target: number) => {
        if (!token) return false;
        const oldFrame = Math.round(seconds(token) * fps);
        if (!Number.isSafeInteger(oldFrame)) return false;
        const mapped = boundaries.get(oldFrame);
        if (mapped !== undefined && mapped !== target) return false;
        boundaries.set(oldFrame, target);
        const text = format(target, token);
        if (text !== token) edits.push({ start, end: start + token.length, text });
        return true;
    };
    let anyTimecode = false;
    for (const [index, header] of headers.entries()) {
        if (Number(header[1] ?? header[2]) !== index + 1) return undefined;
        const lineStart = (header.index ?? 0) + header[0].length;
        const newline = prompt.indexOf("\n", lineStart);
        const line = prompt.slice(lineStart, newline < 0 ? prompt.length : newline);
        const leading = /^[:：–—]\s*/.exec(line)?.[0] || "";
        const afterLabel = line.slice(leading.length);
        const labelBase = lineStart + leading.length;
        const at = entry.exec(afterLabel);
        const afterEntry = at ? afterLabel.slice(at[0].length) : afterLabel;
        const entryBase = labelBase + (at ? at[0].length : 0);
        if (at) {
            anyTimecode = true;
            if (!addToken(labelBase + at[0].indexOf(at[1]), at[1], frames[index])) return undefined;
        }
        const span = range.exec(afterEntry);
        if (span) {
            anyTimecode = true;
            const first = span[0].indexOf(span[1]);
            const second = span[0].indexOf(span[2], first + span[1].length);
            if (first < 0 || second < 0) return undefined;
            if (!addToken(entryBase + first, span[1], frames[index])) return undefined;
            if (!addToken(entryBase + second, span[2], frames[index + 1])) return undefined;
        }
    }
    if (!anyTimecode) return undefined;
    // Declared cuts may repeat boundary timecodes outside the heading line.
    for (const cut of prompt.matchAll(explicitCut)) {
        const token = cut[1] ?? cut[2];
        const relative = token ? cut[0].indexOf(token) : -1;
        if (!token || relative < 0) continue;
        const start = (cut.index ?? 0) + relative, end = start + token.length;
        if (edits.some(edit => start < edit.end && edit.start < end)) continue;
        const target = boundaries.get(Math.round(seconds(token) * fps));
        if (target === undefined) continue;
        const text = format(target, token);
        if (text !== token) edits.push({ start, end, text });
    }
    if (!edits.length) return undefined;
    edits.sort((a, b) => b.start - a.start);
    for (let i = 1; i < edits.length; i++) if (edits[i].end > edits[i - 1].start) return undefined;
    let next = prompt;
    for (const edit of edits) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
    if (next === prompt || formalClipScheduleIssue(source, segmentId, next)) return undefined;
    return next;
}
