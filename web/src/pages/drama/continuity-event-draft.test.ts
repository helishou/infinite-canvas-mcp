import assert from 'node:assert/strict';
import test from 'node:test';
import { replayContinuityFact } from "./continuity-timeline-model";
import { appendContinuityChange, appendContinuityFirstObservation, continuityChangeFormInput, type ContinuityChangeInput } from './continuity-event-draft';
const shots = [{ id: 'S', timeline_id: 'T', story_order: 1, start_frame: 200, end_frame: 272, duration_frames: 72 }];
const fixture = (): Record<string, any> => ({ contract_version: 2, facts: [{ id: 'F', allowed_values: ['a', 'b'] }], timelines: [{ id: 'T' }], initial: [{ timeline_id: 'T', fact_id: 'F', value: 'a' }], events: [] as Record<string, any>[], requirements: [] as Record<string, any>[], coverage: [] as Record<string, any>[] });
const input: ContinuityChangeInput = { shotId: 'S', factId: 'F', frame: '36', after: 'b', reason: 'The object changes hands', sourceBlockId: 'B' };
let index = 0; const id = () => `new${++index}`;
test('inline and advanced creation append one atomic linked ledger change without mutating input', () => {
 const ledger = fixture(), before = structuredClone(ledger), result = appendContinuityChange(ledger, shots, input, 'digest', id, true);
 assert.deepEqual(ledger, before); assert.equal(result.ledger.events[0].before, 'a'); assert.equal(result.ledger.events[0].local_frame, 36);
 assert.equal(result.ledger.events[0].after, 'b'); assert.deepEqual(result.ledger.requirements[0].event_ids, [result.eventId]); assert.deepEqual(result.ledger.coverage[0].event_ids, [result.eventId]); assert.equal(result.ledger.coverage[0].source_digest, 'digest');
});
test('missing state is rejected, but a change without a matching script passage is still confirmable', () => {
 assert.throws(() => appendContinuityChange(fixture(), shots, { ...input, after: '' }, 'digest', id, true), /EVENT_FIELDS_REQUIRED/);
 assert.equal(appendContinuityChange(fixture(), shots, { ...input, reason: ' ' }, 'digest', id, true).ledger.events[0].reason, '');
 const result = appendContinuityChange(fixture(), shots, { ...input, sourceBlockId: '' }, undefined, id, true);
 assert.equal(result.ledger.events[0].after, 'b');
 assert.equal(result.ledger.events[0].source_anchor, undefined);
 assert.equal(result.ledger.requirements[0].source_anchor, undefined);
 assert.equal(result.ledger.coverage.length, 0);
});
test('empty, fractional and out-of-window positions are rejected', () => {
 for (const frame of ['', '-1', '2.5', '72']) assert.throws(() => appendContinuityChange(fixture(), shots, { ...input, frame }, 'digest', id, true), /INVALID_EVENT_FRAME/);
});
test('a second same-Shot event derives its before-state and extends existing reviewed coverage once', () => {
 const first = appendContinuityChange(fixture(), shots, input, 'digest', id, true);
 const second = appendContinuityChange(first.ledger, shots, { ...input, frame: '37', after: 'a' }, 'digest', id, true);
 assert.equal(second.ledger.events[1].before, 'b'); assert.equal(second.ledger.coverage.length, 1); assert.equal(second.ledger.coverage[0].event_ids.length, 2);
 assert.throws(() => appendContinuityChange(second.ledger, shots, input, 'digest', id, true), /EVENT_ANCHOR_OCCUPIED/);
});
test('stale evidence is not silently refreshed for other registered events', () => {
 const first = appendContinuityChange(fixture(), shots, input, 'old', id, true);
 assert.throws(() => appendContinuityChange(first.ledger, shots, { ...input, frame: '37' }, 'new', id, true), /EVENT_COVERAGE_REVIEW_REQUIRED/);
 assert.equal(first.ledger.coverage[0].source_digest, 'old');
});
test('legacy advanced creation retains absolute-frame anchors', () => {
 const result = appendContinuityChange(fixture(), shots, { ...input, frame: '236' }, 'digest', id, false);
 assert.equal(result.ledger.events[0].frame, 236); assert.equal(result.ledger.events[0].local_frame, undefined);
});

test('an omitted reason never blocks a change and is stored trimmed', () => {
 for (const reason of ['', ' ', '改']) assert.equal(appendContinuityChange(fixture(), shots, { ...input, reason }, 'digest', id, true).ledger.events[0].reason, reason.trim());
});

test('record-change task preserves the selected Shot/fact and starts inside its visible interval', () => {
 const ledger = fixture(); ledger.events.push({ shot_id: 'S', fact_id: 'F', local_frame: 12 });
 const form = continuityChangeFormInput(ledger, shots[0], 'F', 12);
 assert.deepEqual(form, { shotId: 'S', factId: 'F', frame: '13', after: '', reason: '', sourceBlockId: '' });
 assert.equal(ledger.events.length, 1);
});

test('first in-cell change pairs an explicit timeline initial with the event and evidence, never a guessed value', () => {
 const ledger = fixture(); ledger.initial = [{ timeline_id: 'other', fact_id: 'F', value: 'b' }];
 const original = structuredClone(ledger);
 for (const initialValue of [undefined, '', 'not-allowed']) {
  assert.throws(() => appendContinuityChange(ledger, shots, { ...input, initialValue }, 'digest', id, true), /EVENT_INITIAL_STATE_MISSING/);
 }
 for (const initialValue of ['a', 'unknown']) {
  const next = appendContinuityChange(ledger, shots, { ...input, initialValue }, 'digest', id, true);
  assert.deepEqual(next.ledger.initial, [...original.initial, { timeline_id: 'T', fact_id: 'F', value: initialValue }]);
  assert.equal(next.ledger.events[0].before, initialValue);
  assert.equal(next.ledger.events[0].local_frame, 36);
  assert.equal('initialValue' in next.ledger.events[0], false);
  assert.deepEqual(next.ledger.requirements[0].event_ids, [next.eventId]);
  assert.deepEqual(next.ledger.coverage[0].event_ids, [next.eventId]);
 }
 assert.deepEqual(ledger, original);
});

test('first-change input never overwrites an existing baseline, a prior event or a blocked anchor', () => {
 const ledger = fixture(), selected = { ...input, initialValue: 'b' };
 const first = appendContinuityChange(ledger, shots, selected, 'digest', id, true);
 assert.deepEqual(first.ledger.initial, ledger.initial);
 assert.equal(first.ledger.events[0].before, 'a');
 const noInitial = { ...first.ledger, initial: [] };
 const second = appendContinuityChange(noInitial, shots, { ...input, frame: '40', initialValue: 'a', after: 'a' }, 'digest', id, true);
 assert.equal(second.ledger.events[1].before, 'unknown');
 assert.deepEqual(second.ledger.initial, []);
 assert.throws(() => appendContinuityChange(noInitial, shots, selected, 'digest', id, true), /EVENT_ANCHOR_OCCUPIED/);
 assert.throws(() => appendContinuityChange(noInitial, shots, { ...selected, frame: '12' }, 'stale', id, true), /EVENT_COVERAGE_REVIEW_REQUIRED/);
 assert.deepEqual(noInitial.initial, []);
});

test('first shot observation is atomic, refuses absent subjects and never backfills an earlier shot', () => {
 const shots = ['S1', 'S2', 'S3', 'S4'].map((name, index) => ({
  id: name, timeline_id: 'T', story_order: index, start_frame: index * 24, duration_frames: 24, end_frame: (index + 1) * 24,
  subject_usages: index === 1 ? [{ subjectId: 'SUB', presentation: 'offscreen_voice' }] :
   [{ subjectId: 'SUB', presentation: 'visible', localStartFrame: 4, localEndFrame: 20 }],
 }));
 const subjects = [{ id: 'SUB', entityRef: { kind: 'character', id: 'C' } }];
 const previous = { ...fixture(), facts: [], initial: [], events: [] };
 const draft = { ...input, shotId: 'S3', after: ' 白衣 ', sourceBlockId: '', newFact: { subjectId: 'SUB', name: ' 衣装 ' } };
 assert.throws(() => appendContinuityFirstObservation(previous, shots, subjects, { ...draft, shotId: 'S2' }, undefined, id, true), /EVENT_FIELDS_REQUIRED/);
 const result = appendContinuityFirstObservation(previous, shots, subjects, draft, undefined, id, true);
 assert.deepEqual(previous.facts, []);
 assert.deepEqual(previous.events, []);
 assert.deepEqual(result.ledger.facts[0], { id: result.factId, object_kind: 'character', object_id: 'C', display_name: '衣装', allowed_values: ['白衣'], value_descriptions: { 白衣: '白衣' } });
 assert.equal(result.ledger.events[0].local_frame, 4);
 assert.equal(result.ledger.events[0].before, 'unknown');
 assert.deepEqual(result.ledger.requirements[0].event_ids, [result.eventId]);
 assert.deepEqual(replayContinuityFact(result.ledger, shots, 'T', result.factId).map(shot => shot.after), ['unknown','unknown','白衣','白衣']);
 assert.throws(() => appendContinuityFirstObservation(result.ledger, shots, subjects, draft, undefined, id, true), /FIRST_OBSERVATION_DUPLICATE/);
});
