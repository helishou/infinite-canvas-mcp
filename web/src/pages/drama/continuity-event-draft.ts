import { continuityUsage } from "./continuity-timeline-model";
import { continuityEventAnchor } from './continuity-event-anchor';
type Row = Record<string, any>;
export const continuityReasonLength = (value: string) => Array.from(value.trim()).length;
export type ContinuityChangeInput = { shotId: string; factId: string; frame: string; after: string; reason: string; sourceBlockId: string; initialValue?: string; newFact?: { subjectId: string; name: string } };
/** 规范化摘要为准；覆盖行按当前规则摘要校验。 */
export type ContinuitySourceDigest = string;
export const continuityDigestRef = (value?: string) => value ? { digest: value, accepted: [value] } : undefined;
/** Only the first change with no usable prior state can supply a timeline initial.
 * Preview and confirmation use the same rule. A moved anchor or a newer ledger
 * may already have a prior state; never overwrite it with a stale form choice.
 */
export function continuityChangePosition(ledger: Row, shots: Row[], input: ContinuityChangeInput, local: boolean, persistLocal = local) {
    if (!input.frame.trim()) throw new Error('INVALID_EVENT_FRAME');
    const position = (source: Row) => continuityEventAnchor(source, shots, input.shotId, input.factId, Number(input.frame), local, persistLocal);
    try {
        return { state: position(ledger), initial: undefined };
    } catch (error) {
        if (!(error instanceof Error) || error.message !== 'EVENT_INITIAL_STATE_MISSING') throw error;
        const shot = shots.find(row => row.id === input.shotId);
        const fact = (ledger.facts || []).find((row: Row) => row.id === input.factId);
        const value = input.initialValue;
        if (!shot?.timeline_id || !value || !(value === 'unknown' || fact?.allowed_values?.includes(value))) throw error;
        const initial = [...(ledger.initial || []), { timeline_id: shot.timeline_id, fact_id: input.factId, value }];
        return { state: position({ ...ledger, initial }), initial };
    }
}

/** Both editing surfaces use the same atomic six-collection ledger update. */
export function appendContinuityChange(ledger: Row, shots: Row[], input: ContinuityChangeInput, sourceDigest: ContinuitySourceDigest | undefined, makeId: () => string, local: boolean, persistLocal = local): { eventId: string; ledger: Row } {
    const shot = shots.find(row => row.id === input.shotId), fact = (ledger.facts || []).find((row: Row) => row.id === input.factId), digest = continuityDigestRef(sourceDigest);
    if (!shot || !fact || !input.after || !(input.after === 'unknown' || fact.allowed_values?.includes(input.after)) || Boolean(input.sourceBlockId) !== Boolean(digest?.digest)) throw new Error('EVENT_FIELDS_REQUIRED');
    const { state, initial } = continuityChangePosition(ledger, shots, input, local, persistLocal);
    if (initial) ledger = { ...ledger, initial };
    const eventId = makeId(), timeline_id = shot.timeline_id, source_anchor = input.sourceBlockId ? { block_id: input.sourceBlockId } : undefined;
    const event = { id: eventId, timeline_id, fact_id: input.factId, shot_id: input.shotId, ...state.anchor, before: state.before, after: input.after, reason: input.reason.trim(), ...(source_anchor ? { source_anchor } : {}) };
    const coverage = [...(ledger.coverage || [])];
    if (!source_anchor) return { eventId, ledger: { ...ledger, events: [...(ledger.events || []), event], requirements: [...(ledger.requirements || []), { id: makeId(), timeline_id, shot_id: input.shotId, fact_id: input.factId, kind: 'change', event_ids: [eventId] }] } };
    const prior = coverage.find((row: Row) => row.source_anchor?.block_id === input.sourceBlockId && row.evidence_kind === 'explicit_change');
    if (prior && (!digest!.accepted.includes(String(prior.source_digest)) || prior.timeline_id !== timeline_id)) throw new Error('EVENT_COVERAGE_REVIEW_REQUIRED');
    const evidence = { id: prior?.id || makeId(), timeline_id, source_anchor, source_digest: digest!.digest, evidence_kind: 'explicit_change', fact_ids: [...new Set([...(prior?.fact_ids || []), input.factId])], event_ids: [...new Set([...(prior?.event_ids || []), eventId])], shot_ids: [...new Set([...(prior?.shot_ids || []), input.shotId])] };
    return { eventId, ledger: { ...ledger, events: [...(ledger.events || []), event], requirements: [...(ledger.requirements || []), { id: makeId(), timeline_id, shot_id: input.shotId, fact_id: input.factId, kind: 'change', event_ids: [eventId], source_anchor }], coverage: prior ? coverage.map((row: Row) => row.id === prior.id ? { ...prior, ...evidence } : row) : [...coverage, evidence] } };
}

/** A new form starts in the selected visible interval; no ledger row is created here. */
export function continuityChangeFormInput(ledger: Row, shot: Row, factId: string, visibleStart = 0): ContinuityChangeInput {
    const used = new Set((ledger.events || []).filter((row: Row) => row.shot_id === shot.id && row.fact_id === factId).map((row: Row) => row.local_frame));
    const last = Math.max(0, Number(shot.duration_frames) - 1);
    let frame = Math.min(last, Math.max(0, visibleStart));
    while (used.has(frame) && frame < last) frame++;
    return { shotId: String(shot.id), factId, frame: String(frame), after: "", reason: "", sourceBlockId: "" };
}

/** Create the track and its first observed value atomically; never backfill a known initial. */
export function appendContinuityFirstObservation(ledger: Row, shots: Row[], subjects: Row[], input: ContinuityChangeInput, digest: ContinuitySourceDigest | undefined, makeId: () => string, localAnchor: boolean) {
    const shot = shots.find(row => row.id === input.shotId);
    const subject = subjects.find(row => row.id === input.newFact?.subjectId);
    const entity = subject?.entityRef;
    const name = input.newFact?.name.trim(), after = input.after.trim();
    const start = shot && subject ? continuityUsage(shot, String(subject.id)).windows[0]?.start : undefined;
    if (start === undefined || !entity?.id || !["character", "scene", "asset"].includes(entity.kind) || !name || !after || after === "unknown") {
        throw new Error("EVENT_FIELDS_REQUIRED");
    }
    const facts: Row[] = ledger.facts || [];
    if (facts.some(row => row.object_kind === entity.kind && row.object_id === entity.id &&
        String(row.display_name || row.name || row.property || "").trim().toLocaleLowerCase() === name.toLocaleLowerCase())) {
        throw new Error("FIRST_OBSERVATION_DUPLICATE");
    }
    const factId = makeId();
    const fact = { id: factId, display_name: name, object_kind: entity.kind, object_id: entity.id,
        allowed_values: [after], value_descriptions: { [after]: after } };
    return { factId, ...appendContinuityChange({ ...ledger, facts: [...facts, fact] }, shots,
        { ...input, factId, after, frame: String(start), initialValue: "unknown" }, digest, makeId, true, localAnchor) };
}
