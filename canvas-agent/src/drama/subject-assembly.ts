import { isSubjectPromptAssembly } from "./production-contract.js";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) : [];
const entityKey = (kind: unknown, id: unknown) => `${String(kind || "")}:${String(id || "")}`;

/** Resize inherited appearance windows without leaving stale intervals outside a Shot. */
export function resizeSubjectUsages(usages: unknown, previousDuration: number, duration: number): Row[] {
    return rows(usages).flatMap(usage => {
        if (usage.localStartFrame === undefined && usage.localEndFrame === undefined) return [usage];
        const start = Number(usage.localStartFrame ?? 0);
        const oldEnd = Number(usage.localEndFrame ?? previousDuration);
        const end = Math.min(duration, oldEnd === previousDuration ? duration : oldEnd);
        if (start >= duration || end <= start) return [];
        return [{ ...usage, localStartFrame: start, localEndFrame: end }];
    });
}

/** Local non-dialogue anchors follow the authored Shot duration; IDs and facts stay unchanged. */
export function resizeShotAnchors(source: Row, shot: Row, previousDuration: number) {
    const duration = Number(shot.duration_frames);
    const frame = (value: number, end = false) => Math.min(end ? duration : duration - 1, Math.max(0, Math.round(value * duration / previousDuration)));
    shot.subject_usages = resizeSubjectUsages(shot.subject_usages, previousDuration, duration);
    // Dialogue windows follow the same proportional timing: Shot.utterance_refs and the
    // owning utterances.start/end must stay on the exact same local frame. A reference
    // that reaches the old cut (previousDuration) lands on the new cut (duration), so
    // cross-shot speech keeps satisfying the continuity check.
    const utteranceBounds = new Map<string, { start: number; end: number }>();
    for (const ref of rows(shot.utterance_refs)) {
        const previousStart = Number(ref.localStartFrame), previousEnd = Number(ref.localEndFrame);
        if (!Number.isInteger(previousStart) || !Number.isInteger(previousEnd)) continue;
        const start = Math.min(frame(previousStart), duration - 1);
        const end = Math.min(duration, Math.max(frame(previousEnd, true), start + 1));
        ref.localStartFrame = start;
        ref.localEndFrame = end;
        const utteranceId = String(ref.utteranceId || "");
        if (!utteranceId) continue;
        const current = utteranceBounds.get(utteranceId);
        utteranceBounds.set(utteranceId, current
            ? { start: Math.min(current.start, start), end: Math.max(current.end, end) }
            : { start, end });
    }
    if (utteranceBounds.size) for (const utterance of rows(source.utterances)) {
        const bounds = utteranceBounds.get(String(utterance.id || ""));
        if (!bounds) continue;
        if (utterance.start?.shotId === shot.id) utterance.start.localFrame = bounds.start;
        if (utterance.end?.shotId === shot.id) utterance.end.localFrame = bounds.end;
    }
    for (const keyframe of rows(shot.keyframes)) if (keyframe.anchor === "at_frame" && Number.isInteger(keyframe.localFrame)) keyframe.localFrame = frame(keyframe.localFrame);
    for (const container of [shot.performance, shot.audio, shot.vfx]) if (container && Array.isArray(container.events)) {
        container.events = rows(container.events).map(event => {
            if (!Number.isInteger(event.start) || !Number.isInteger(event.end)) return event;
            const start = frame(event.start), end = Math.max(start + 1, frame(event.end, true));
            return { ...event, start, end };
        });
    }
    for (const event of rows(source.ledger?.events)) if (event.shot_id === shot.id && Number.isInteger(event.local_frame)) event.local_frame = frame(event.local_frame);
}

export type SubjectShotWindow = { shotId: string; timelineId: string; startFrame: number; endFrame: number };
export function subjectShotWindows(source: Record<string, unknown>): Map<string, SubjectShotWindow> {
    const result = new Map<string, SubjectShotWindow>();
    if (!isSubjectPromptAssembly(source)) {
        for (const shot of rows(source.shots)) result.set(String(shot.id), { shotId: String(shot.id), timelineId: String(shot.timeline_id || ""), startFrame: Number(shot.start_frame), endFrame: Number(shot.end_frame) });
        return result;
    }
    const origins = new Map(rows((source.ledger as Row | undefined)?.timelines).map(timeline => [String(timeline.id), Number.isInteger(timeline.start_frame) ? Number(timeline.start_frame) : 0]));
    const timelineIds = [...origins.keys()];
    const defaultTimelineId = timelineIds.includes("main") ? "main" : timelineIds[0] || "main";
    const byTimeline = new Map<string, Row[]>();
    const nextOrder = new Map<string, number>();
    const occupied = new Map<string, Set<number>>();
    for (const original of rows(source.shots)) {
        const shot = { ...original };
        const timelineId = String(shot.timeline_id || defaultTimelineId);
        shot.timeline_id = timelineId;
        const used = occupied.get(timelineId) || new Set<number>();
        let order = Number.isInteger(shot.story_order) && shot.story_order >= 0 ? Number(shot.story_order) : (nextOrder.get(timelineId) || 0);
        if (!Number.isInteger(original.story_order) || original.story_order < 0) while (used.has(order)) order += 1;
        shot.story_order = order;
        used.add(order); occupied.set(timelineId, used);
        nextOrder.set(timelineId, Math.max(nextOrder.get(timelineId) || 0, order + 1));
        const list = byTimeline.get(timelineId) || []; list.push(shot); byTimeline.set(timelineId, list);
    }
    for (const [timelineId, shots] of byTimeline) {
        let cursor = origins.get(timelineId) || 0;
        for (const shot of shots.sort((a, b) => Number(a.story_order) - Number(b.story_order))) {
            const startFrame = cursor;
            cursor += Number(shot.duration_frames);
            result.set(String(shot.id), { shotId: String(shot.id), timelineId, startFrame, endFrame: cursor });
        }
    }
    return result;
}

export type SubjectShotState = { start: Array<Record<string, unknown>>; end: Array<Record<string, unknown>>; unresolved: Array<Record<string, unknown>> };
/** Read-only ledger replay for Prompt/UI projection; never writes state snapshots into the source. */
export function subjectStateProjection(source: Record<string, unknown>): Record<string, SubjectShotState> {
    const ledger = source.ledger as Row | undefined;
    if (!isSubjectPromptAssembly(source) || ledger?.contract_version !== 2) return {};
    const subjects = rows(source.subject_registry), facts = rows(ledger.facts), events = rows(ledger.events), initial = rows(ledger.initial);
    const subjectByEntity = new Map(subjects.map(subject => [entityKey(subject.entityRef?.kind, subject.entityRef?.id), String(subject.id)]));
    const factsById = new Map(facts.map(fact => [String(fact.id), fact]));
    const ownerByFact = new Map(facts.map(fact => [String(fact.id), subjectByEntity.get(entityKey(fact.object_kind, fact.object_id))]));
    const windows = subjectShotWindows(source), shots = rows(source.shots), byTimeline = new Map<string, Row[]>(), output: Record<string, SubjectShotState> = {};
    for (const shot of shots) {
        const timelineId = windows.get(String(shot.id))?.timelineId || String(shot.timeline_id || "main"), list = byTimeline.get(timelineId) || [];
        list.push(shot); byTimeline.set(timelineId, list);
    }
    for (const [timelineId, stream] of byTimeline) {
        const state = new Map<string, string>();
        for (const item of initial.filter(row => row.timeline_id === timelineId)) state.set(String(item.fact_id), String(item.value));
        const orderedEvents = events.filter(event => event.timeline_id === timelineId).sort((a, b) => {
            const aw = windows.get(String(a.shot_id)), bw = windows.get(String(b.shot_id));
            return (Number(aw?.startFrame || 0) + Number(a.local_frame || 0)) - (Number(bw?.startFrame || 0) + Number(b.local_frame || 0)) || String(a.id).localeCompare(String(b.id));
        });
        const eventsByShot = new Map<string, Row[]>();
        for (const event of orderedEvents) { const list = eventsByShot.get(String(event.shot_id)) || []; list.push(event); eventsByShot.set(String(event.shot_id), list); }
        for (const shot of stream.sort((a, b) => Number(windows.get(String(a.id))?.startFrame || 0) - Number(windows.get(String(b.id))?.startFrame || 0))) {
            const shotId = String(shot.id), usedSubjectIds = new Set<string>(), usedFactIds = new Set<string>((shot.continuity_facts || []).map(String));
            for (const usage of rows(shot.subject_usages)) {
                usedSubjectIds.add(String(usage.subjectId));
                for (const factId of usage.continuityFactIds || []) usedFactIds.add(String(factId));
            }
            for (const [factId, ownerId] of ownerByFact) if (ownerId && usedSubjectIds.has(ownerId)) usedFactIds.add(factId);
            const project = () => [...usedFactIds].sort().flatMap(factId => {
                const fact = factsById.get(factId), value = state.get(factId);
                if (!fact || value === undefined || value === "unknown") return [];
                const subjectId = ownerByFact.get(factId);
                const description = fact.value_descriptions?.[value];
                return [{ subjectId, factId, property: fact.property || fact.name || factId, value, description: typeof description === "string" ? description : undefined }];
            });
            const unresolved = [...usedFactIds].filter(factId => !factsById.has(factId) || !state.has(factId) || state.get(factId) === "unknown").map(factId => ({ subjectId: ownerByFact.get(factId), factId, code: "CONTINUITY_STATE_UNRESOLVED" }));
            const start = project();
            for (const event of eventsByShot.get(shotId) || []) state.set(String(event.fact_id), String(event.after));
            output[shotId] = { start, end: project(), unresolved };
        }
    }
    return output;
}
