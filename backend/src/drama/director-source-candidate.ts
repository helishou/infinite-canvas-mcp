import { directorSourceV2Diagnostics } from "@basketikun/canvas-agent/drama/production-contract";
import { subjectShotWindows } from "@basketikun/canvas-agent/drama/subject-assembly";

type Source = Record<string, unknown>;
type Candidate = { source: Source; blockers: [] } | { source: null; blockers: string[] };
const row = (value: unknown): Source | null =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Source : null;

/** Only convert timing when the rest of the source is already expressed in v2 semantics. */
export function buildDirectorSourceCandidate(raw: unknown): Candidate {
    const original = row(raw);
    if (!original || ![1, "1", "1.0", "2", "2.0"].includes(original.version as string | number)) {
        return { source: null, blockers: ["version: 无法确认旧稿格式"] };
    }
    const candidate = structuredClone(original);
    const blockers: string[] = [];
    if (!Array.isArray(candidate.shots) || !Array.isArray(candidate.segments)) blockers.push("shots/segments: 缺少镜头或 Clip 清单");
    const shots = Array.isArray(candidate.shots) ? candidate.shots : [];
    const windows = new Map<string, [number, number]>();
    candidate.version = 2;
    for (const [i, value] of shots.entries()) {
        const shot = row(value);
        const at = `shots[${i}]`;
        if (!shot) { blockers.push(`${at}: 无法读取镜头`); continue; }
        if (Object.hasOwn(shot, "start_frame") || Object.hasOwn(shot, "end_frame")) {
            const start = shot.start_frame, end = shot.end_frame;
            if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
                || end <= start || (shot.duration_frames !== undefined && shot.duration_frames !== end - start)) {
                blockers.push(`${at}: 旧帧窗无效或与 duration_frames 冲突`);
            } else {
                windows.set(String(shot.id), [start, end]);
                shot.duration_frames = end - start;
                delete shot.start_frame;
                delete shot.end_frame;
            }
        } else if ([1, "1", "1.0"].includes(original.version as string | number)) {
            blockers.push(`${at}: v1 镜头缺少可核对的绝对帧窗`);
        }
        // A legacy asset list/state/dialogue can carry intent the v2 projection does not consume.
        for (const field of ["state_in", "state_out", "state_description", "continuity_cues", "required_assets", "characters"]) {
            if (Object.hasOwn(shot, field)) blockers.push(`${at}.${field}: 需要明确迁移到 v2 结构`);
        }
        if (Array.isArray(shot.dialogues) && shot.dialogues.length) blockers.push(`${at}.dialogues: 必须核对后转换为结构化台词引用`);
    }
    if (blockers.length) return { source: null, blockers };
    const invalid = directorSourceV2Diagnostics(candidate);
    if (invalid.length) return { source: null, blockers: invalid.map(issue => `${issue.path.join(".")}: ${issue.message}`) };
    const projected = subjectShotWindows(candidate);
    for (const [id, [start, end]] of windows) {
        const window = projected.get(id);
        if (window?.startFrame !== start || window.endFrame !== end) blockers.push(`shots.${id}: 迁移会改变剪辑帧窗 ${start}–${end}`);
    }
    return blockers.length ? { source: null, blockers } : { source: candidate, blockers: [] };
}
