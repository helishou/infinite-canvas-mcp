/**
 * 成片预览（逐帧拉片式）时间轴：把制作稿的镜头映射到成片/单段视频的真实时间轴。
 *
 * 真值口径：
 * - 镜号按本集正式分镜顺序从 1 编排；时长来自 draft.director.source.shots（duration_frames 按 fps 换算）。
 * - 段边界优先用画布 H3 段视频的实测 duration（与 index.tsx 合成顺序一致），源稿帧数只用于段内分镜比例。
 * - 播放器 loadedmetadata 拿到的成片真实时长是最终锚点；段内镜头分配及全片比例仍是估算，不冒充模型实际剪辑点。
 * 没有真值（无 shots / 无 fps / 无时长）时不编造：返回空列表或按可用帧数均分。
 */
import { buildSegmentTargetIndex } from "./studio-segment-targets";
import { studioShotNumbers } from "./studio-shot-numbering";
import { studioRows, speakerRegistryOf, utterancesOfShot, type StudioRow, type StudioSource } from "./studio-utterance";

export type PreviewClip = {
    id?: string;
    nodeId?: string;
    targetId?: string;
    storageKey?: string;
    outputState?: string;
    /** 分镜计划秒数（无实测时回退）。 */
    duration?: number;
    /** 实际生成时长（媒体归档实测，秒）：段边界按它算，成片切点也按它。 */
    videoDurationSec?: number;
    /** 产生当前视频的 generation_log id；比 storageKey 更能区分「同段重生成」。 */
    generationLogId?: string;
};

export type FinalPreviewShot = {
    key: string;
    id: string;
    /** 集内镜号，按正式分镜顺序从 1 编排。 */
    no: number;
    /** 成片时间轴上的起点/终点（秒）。 */
    start: number;
    end: number;
    sec: number;
    /** 该镜所属剧情段下标与段内起点（#t 缩略图要用段视频自己的时间）。 */
    segmentIndex: number;
    clipKey: string;
    /** 该镜所在段视频的身份（generationLogId 优先，回退 storageKey）：段视频重新生成后此值会变。 */
    videoKey: string;
    clipLocalStart: number;
    /** 段视频时间轴（按归档视频时长缩放，与全集成片的缩放独立）。 */
    clipStart: number;
    clipEnd: number;
    clipDuration: number;
    framing: string;
    movement: string;
    visual: string;
    /** 影策 ShotEditor 真字段：可拍到的动作 / 起幅画面（兼容老稿的 visual 退回）。 */
    action: string;
    imagePrompt: string;
    description: string;
    dialogue: string;
    speaker: string;
};

const num = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
};

/** 成片合成切点用的秒数：优先实际生成时长（媒体归档实测），缺失才回退分镜计划秒数。
 *  模型出片普遍比计划长 0.3~0.7s，按计划秒数裁切会把尾句/收尾动作切掉。 */
export function composeClipSeconds(clip: { duration?: number; videoDurationSec?: number } | undefined): number {
    const actual = num(clip?.videoDurationSec);
    return actual > 0 ? actual : num(clip?.duration);
}

function fpsOf(source: StudioSource): number {
    const fps = num(source.fps_num || 24) / (num(source.fps_den) || 1);
    return fps > 0 ? fps : 24;
}

/** duration_frames 是创作真值；兼容历史 durationMs。f>100 当帧数的旧启发式已废弃。 */
function shotSec(sh: StudioRow, source: StudioSource): number {
    const frames = num(sh.duration_frames ?? sh.durationMs);
    return frames > 0 ? frames / fpsOf(source) : 0;
}

function segmentSec(seg: StudioRow, source: StudioSource): number {
    const frames = num(seg.duration_frames ?? seg.durationMs);
    return frames > 0 ? frames / fpsOf(source) : 0;
}

const str = (value: unknown): string =>
    typeof value === "string" || typeof value === "number" ? String(value) : "";

export type FinalPreviewSegment = {
    segmentIndex: number;
    start: number;
    end: number;
    duration: number;
    durationSource: "media" | "planned" | "unknown";
    plannedDuration: number;
    playable: boolean;
    firstShot?: number;
    lastShot?: number;
};

export function playablePreviewClip(clip: PreviewClip | undefined): boolean {
    return Boolean(clip?.storageKey?.startsWith("video:") && clip.outputState !== "archive_missing" && clip.outputState !== "none");
}

type SegmentGroup = {
    segmentIndex: number;
    clip?: PreviewClip;
    shots: StudioRow[];
    fallbackSec: number;
};

/**
 * 只按当前制作稿的剧情段和真实 H3 绑定取片。重拆镜后，旧段仍可能留在同一张画布上；
 * 数量相等不意味着一一对应。返回的下标始终是源稿段号，缺段留空，避免预览和批注移位。
 */
export function finalClipSlots<T extends PreviewClip>(source: StudioSource, media: readonly T[], clipGroups?: unknown): (T | undefined)[] {
    const segments = studioRows(source.segments);
    const videos = media.filter(clip => str(clip.storageKey).startsWith("video:"));
    if (!segments.length) return videos;
    const targets = buildSegmentTargetIndex({ clipGroups });
    const address = (nodeId: string, clipId: string) => JSON.stringify([nodeId, clipId]);
    const bound = new Map([...targets].map(([id, target]) => [address(target.nodeId, target.segmentId), id]));
    const byTarget = new Map<string, T | undefined>();
    for (const clip of videos) {
        const binding = bound.get(address(str(clip.nodeId), str(clip.id)));
        const id = str(clip.targetId) || binding || str(clip.id);
        if (!id || (binding ? binding !== id : targets.has(id))) continue;
        // 无完整制作绑定且多个节点声称同一段时，不能按遍历顺序任选。
        byTarget.set(id, byTarget.has(id) ? undefined : clip);
    }
    return segments.map(segment => byTarget.get(str(segment.id)));
}

function buildGroups(source: StudioSource, clips: readonly (PreviewClip | undefined)[]): SegmentGroup[] {
    const shots = studioRows(source.shots);
    const segments = studioRows(source.segments);
    if (!segments.length) {
        return [{ segmentIndex: 0, clip: clips[0], shots, fallbackSec: 0 }];
    }
    const shotById = new Map<string, StudioRow>();
    shots.forEach((sh) => { const id = str(sh.id); if (id) shotById.set(id, sh); });
    const position = new Map<StudioRow, number>();
    shots.forEach((sh, i) => position.set(sh, i));
    const groups: SegmentGroup[] = segments.map((seg, i) => ({
        segmentIndex: i,
        clip: clips[i],
        shots: [],
        fallbackSec: segmentSec(seg, source),
    }));
    const assigned = new Set<StudioRow>();
    // 1) shot_ids 是编译真值，优先按它归段。
    groups.forEach((group, i) => {
        const ids = Array.isArray(segments[i].shot_ids) ? segments[i].shot_ids.map(str).filter(Boolean) : [];
        for (const id of ids) {
            const sh = shotById.get(id);
            if (sh && !assigned.has(sh)) { group.shots.push(sh); assigned.add(sh); }
        }
    });
    // 2) 老稿只有 shot.segment_id 时按它归段。
    groups.forEach((group, i) => {
        const id = str(segments[i].id);
        for (const sh of shots) {
            if (assigned.has(sh) || !id || str(sh.segment_id) !== id) continue;
            group.shots.push(sh);
            assigned.add(sh);
        }
    });
    // 3) 都没有关联字段时，按镜头累计帧窗落段；绝不把未关联镜头静默丢掉。
    const unassigned = shots.filter((sh) => !assigned.has(sh));
    if (unassigned.length) {
        const windows: number[] = [];
        groups.reduce((cursor, g) => {
            const planned = g.shots.reduce((s, sh) => s + shotSec(sh, source), 0);
            const boundary = cursor + (planned > 0 ? planned : g.fallbackSec);
            windows.push(boundary);
            return boundary;
        }, 0);
        let cursor = 0;
        for (const sh of unassigned) {
            const mid = cursor + shotSec(sh, source) / 2;
            let idx = windows.findIndex((b) => mid < b || b <= 0);
            if (idx < 0) idx = groups.length - 1;
            groups[idx].shots.push(sh);
            assigned.add(sh);
            cursor += shotSec(sh, source);
        }
    }
    // 归段后按源稿顺序复原（第 2、3 步可能乱序），不做内容过滤。
    for (const group of groups) group.shots.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
    return groups;
}

/**
 * 生成预览时间轴。options.segmentIndex 可做单段投影；制作台始终展示全集，切段只切换播放器。
 * options.videoDuration 是播放器实测成片时长，参与整体缩放。
 */
export function finalPreviewTimeline(
    source: StudioSource,
    clipMedia: readonly PreviewClip[] = [],
    options: { segmentIndex?: number; videoDuration?: number; clipGroups?: unknown } = {},
): { shots: FinalPreviewShot[]; totalSec: number; segments: FinalPreviewSegment[] } {
    const shots = studioRows(source.shots);
    if (!shots.length) return { shots: [], totalSec: 0, segments: [] };
    const numberByShot = studioShotNumbers(shots);
    let groups = buildGroups(source, finalClipSlots(source, clipMedia, options.clipGroups));
    let shotOffset = 0;
    if (typeof options.segmentIndex === "number") {
        const picked = groups[options.segmentIndex];
        if (!picked) return { shots: [], totalSec: 0, segments: [] };
        // 修改意见按全集镜 key 写回。单段播放器只重置时间，不能把第二段的镜 key 从 0 重编。
        shotOffset = groups.slice(0, options.segmentIndex).reduce((count, group) => count + group.shots.length, 0);
        groups = [picked];
    }

    type TimedGroup = SegmentGroup & { start: number; dur: number; localSecs: number[]; weights: number[]; weightTotal: number };
    let cursor = 0;
    const timed: TimedGroup[] = groups.map((g) => {
        const localSecs = g.shots.map((sh) => shotSec(sh, source));
        const planned = localSecs.reduce((s, v) => s + v, 0);
        // 优先实际生成时长（媒体实测），没有才用分镜计划秒数；成片按实际时长拼接。
        const measured = playablePreviewClip(g.clip) ? composeClipSeconds(g.clip) : num(g.clip?.duration);
        const dur = measured > 0 ? measured : (planned > 0 ? planned : g.fallbackSec);
        // Unknown shot durations receive an equal average weight, never a
        // second unbounded share on top of the known shots' full allocation.
        const knownCount = localSecs.filter(sec => sec > 0).length;
        const unknownWeight = knownCount ? planned / knownCount : 1;
        const weights = localSecs.map(sec => sec > 0 ? sec : unknownWeight);
        const weightTotal = weights.reduce((sum, value) => sum + value, 0);
        const group = { ...g, start: cursor, dur, localSecs, weights, weightTotal };
        cursor += dur;
        return group;
    });
    const rawTotal = cursor;
    const globalScale = num(options.videoDuration) > 0 && rawTotal > 0 ? num(options.videoDuration) / rawTotal : 1;
    const result: FinalPreviewShot[] = [];
    const ranges: FinalPreviewSegment[] = [];
    const speakers = speakerRegistryOf(source);
    for (const group of timed) {
        let t = group.start * globalScale;
        let clipTime = 0;
        group.shots.forEach((sh, j) => {
            const local = j === group.shots.length - 1 ? Math.max(0, group.dur - clipTime)
                : group.weightTotal > 0 ? group.dur * group.weights[j] / group.weightTotal : 0;
            const end = j === group.shots.length - 1 ? (group.start + group.dur) * globalScale : t + local * globalScale;
            const lines = utterancesOfShot(source, sh, speakers);
            const cam = (sh.camera || {}) as StudioRow;
            const index = shotOffset + result.length;
            result.push({
                key: `${str(sh.id) || sh.story_order || index}:${index}`,
                id: str(sh.id),
                no: numberByShot.get(sh)!,
                start: t,
                end,
                sec: end - t,
                segmentIndex: group.segmentIndex,
                clipKey: playablePreviewClip(group.clip) ? str(group.clip?.storageKey) : "",
                videoKey: str(group.clip?.generationLogId) || str(group.clip?.storageKey),
                clipLocalStart: group.localSecs.slice(0, j).reduce((s, v) => s + v, 0),
                clipStart: clipTime,
                clipEnd: clipTime + local,
                clipDuration: group.dur,
                framing: str(cam.framing),
                movement: str(cam.movement) || str(cam.description),
                visual: str(sh.visual || sh.action || sh.imagePrompt),
                // 老稿没有 action 时用 visual 退回；imagePrompt 不编造，缺就是空。
                action: str(sh.action || sh.visual),
                imagePrompt: str(sh.imagePrompt),
                description: str(sh.description || sh.state_description || sh.imagePrompt),
                dialogue: lines.map((l) => l.text).join(" / "),
                speaker: str(lines[0]?.speaker),
            });
            t = end;
            clipTime += local;
        });
        ranges.push({ segmentIndex: group.segmentIndex, plannedDuration: group.localSecs.reduce((sum, n) => sum+n, 0) || group.fallbackSec, start: group.start * globalScale,
            end: (group.start + group.dur) * globalScale, duration: group.dur,
            durationSource: playablePreviewClip(group.clip) && num(group.clip?.videoDurationSec) > 0 ? "media" : group.dur > 0 ? "planned" : "unknown",
            playable: playablePreviewClip(group.clip),
            firstShot: group.shots.length ? numberByShot.get(group.shots[0]) : undefined,
            lastShot: group.shots.length ? numberByShot.get(group.shots.at(-1)!) : undefined,
        });
    }
    return { shots: result, totalSec: rawTotal * globalScale, segments: ranges };
}

/** 参考视频顶部时间码：mm:ss.mmm。 */
export function formatPreviewTimecode(sec: number): string {
    // 先取整到毫秒再拆分：直接 floor((s - floor(s)) * 1000) 会被浮点误差吃掉 1ms（30.249 → 30.248）。
    const totalMs = Math.round(Math.max(0, num(sec)) * 1000);
    const mm = Math.floor(totalMs / 60_000);
    const ss = Math.floor((totalMs % 60_000) / 1000);
    const ms = totalMs % 1000;
    return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** 当前播放器中的镜头时间窗。0 表示段视频尚未读到实测时长。 */
export function previewShotWindow(shot: FinalPreviewShot, clipVideoDuration?: number): { start: number; end: number } {
    if (clipVideoDuration === undefined) return { start: shot.start, end: shot.end };
    const scale = clipVideoDuration > 0 && shot.clipDuration > 0 ? clipVideoDuration / shot.clipDuration : 1;
    return { start: shot.clipStart * scale, end: shot.clipEnd * scale };
}

/** 当前时间落入哪一镜。单段预览只在当前有视频的段内高亮，但返回全集行下标。 */
export function activePreviewShotIndex(
    shots: readonly FinalPreviewShot[], time: number, clip?: { segmentIndex: number; duration: number },
): number {
    const t = num(time);
    let last = -1;
    for (let i = 0; i < shots.length; i++) {
        const shot = shots[i];
        if (clip && (shot.segmentIndex !== clip.segmentIndex || !shot.clipKey)) continue;
        last = i;
        const window = previewShotWindow(shot, clip?.duration);
        if (t < window.start) return -1;
        if (t < window.end) return i;
    }
    return last;
}
