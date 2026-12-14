"""Regression checks for missing identity bindings and ledger leakage."""
import copy
import json
import pathlib
import sys
import tempfile
import unittest

root = pathlib.Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(root / "scripts"))
from canvas_model_contract import (subject_coverage_errors, check_source_and_text,
                                   render_continuity, internal_ids, validate_model_text, validation_input)
from canvas_source_contract import validate
from audit_storyboard_quality import compile_segment
from h3_final_format import file_contract, validate_h3_file


def production():
    # Real upstream media/shot contracts; a silent character identity replaces
    # the fixture's composition-only reference to exercise missing coverage.
    value = json.loads((root / "examples/01-mecha.production.json").read_text(encoding="utf-8"))
    value.pop("prompt_detail_policy", None)
    segment = value["segments"][0]
    segment.pop("prompt_detail_policy", None)
    ref = segment["references"][0]
    entity = value["shots"][0]["characters"][0]["id"]
    ref.update(role="identity", entity_id=entity, shot_ids=segment["shot_ids"])
    segment["subjects"] = []
    return value, segment, entity


def add_subject(segment, entity):
    segment["subjects"] = [{"label": "<Subject 1>", "entity_id": entity,
                            "definition": "<Subject 1> is the armored operator referenced from <Picture 1>.",
                            "retention": "<Subject 1> ([Shot 1], [Shot 2]): partially_preserved - retain the approved armor and silhouette.",
                            "shot_ids": list(segment["shot_ids"])}]


class ModelContractTests(unittest.TestCase):
    def test_migrated_numeric_version_is_accepted_without_rewriting_source(self):
        from audit_storyboard_quality import shape
        value, _, _ = production()
        value["version"] = 2
        shape(value)
        self.assertEqual(value["version"], 2)

    def test_legacy_scene_block_matches_script_projection_and_preserves_digest(self):
        from continuity_v2 import audit, digest
        block = {"id": "SC01", "kind": "action", "text": "女子隔帘辩解。"}
        value = {"script_scenes": [{"id": "SC01", "scene_id": "S01", "thread": "A", "text": block["text"]}],
                 "shots": [], "segments": [], "ledger": {"contract_version": 2, "facts": [], "timelines": [],
                 "initial": [], "events": [], "requirements": [], "coverage": [{"id": "C1",
                 "source_anchor": {"block_id": "SC01"}, "source_digest": digest({"scene_id": "S01", "block": block}),
                 "evidence_kind": "unresolved_review", "fact_ids": [], "event_ids": []}]}}
        original = copy.deepcopy(value)
        report = audit(value)
        codes = {item["code"] for item in report["diagnostics"]}
        self.assertNotIn("CONTINUITY_COVERAGE_SOURCE", codes)
        self.assertNotIn("CONTINUITY_COVERAGE_STALE", codes)
        self.assertIn("CONTINUITY_COVERAGE_UNRESOLVED", codes)
        self.assertEqual(value, original)
        self.assertEqual(report["sourceDigest"], digest(original))

    def test_storyboard_structure_warnings_and_compiled_receipt(self):
        from canvas_source_contract import contract
        contract_value = contract()
        self.assertFalse(contract_value["storyboardPolicy"]["defaultForNewProductions"])
        self.assertEqual(contract_value["templates"]["manual_storyboard_override"]["storyboard_policy"], {"version": 1})
        value = json.loads((root / "examples/02-drama.production.json").read_text(encoding="utf-8"))
        value['storyboard_policy'] = {'version': 1}
        for shot in value['shots']:
            shot['camera'].update(framing='CU', attention_subject_ids=[shot['characters'][0]['id']], editorial_reason='Read the changing response and retain the eyeline')
        segment = value['segments'][0]
        text = compile_segment(value, segment)
        check_source_and_text(value, segment, text)
        with self.assertRaisesRegex(ValueError, 'STORYBOARD_COMPILED_COVERAGE'):
            check_source_and_text(value, segment, text.replace('Framing: close-up.', 'Framing omitted.'))
        shot = value['shots'][0]
        shot['camera']['framing'] = 'MS'
        shot['characters'] = value['shots'][0]['characters'] + [{'id': 'another-visible-person'}]
        issues = validate(value, 'publish')
        self.assertTrue(any(d['code'] == 'DIALOGUE_WIDE_COVERAGE' and d['severity'] == 'warning' for d in issues))
        del shot['camera']['editorial_reason']
        self.assertTrue(any(d['code'] == 'STORYBOARD_EDITORIAL_REASON_REQUIRED' and d['severity'] == 'error' for d in validate(value, 'publish')))
        self.assertTrue(any(d['code'] == 'STORYBOARD_EDITORIAL_REASON_REQUIRED' and d['severity'] == 'warning' for d in validate(value, 'edit')))

    def test_new_compiler_preserves_authored_camera_without_synthetic_dialogue_cuts(self):
        value = json.loads((root / "examples/02-drama.production.json").read_text(encoding="utf-8"))
        value.pop("storyboard_policy", None)
        value.pop("prompt_detail_policy", None)
        for segment in value["segments"]:
            segment.pop("prompt_detail_policy", None)
            compiled = compile_segment(value, segment)
            if any(not line.get("voiceover", False) for sid in segment["shot_ids"] for shot in value["shots"] if shot["id"] == sid for line in shot["dialogues"]):
                self.assertNotIn("Dialogue-led editorial coverage derived from the immutable speaker and frame schedule", compiled)
                self.assertNotIn("face and shoulders as the active speaker", compiled)

    def test_scoped_storyboard_does_not_upgrade_context_shots(self):
        value = json.loads((root / "examples/02-drama.production.json").read_text(encoding="utf-8"))
        value['storyboard_policy'] = {'version': 1}
        segment = value['segments'][0]
        selected = set(segment['shot_ids'])
        value['segments'] = [segment]
        value['_canvas_compilation_scope'] = {'scope': {'targetIds': [segment['id']]}}
        for shot in value['shots']:
            if shot['id'] in selected:
                shot['camera'].update(framing='CU', attention_subject_ids=[shot['characters'][0]['id']], editorial_reason='Read the changed reaction')
        value['shots'].append({'id': 'HISTORICAL_CONTEXT', 'camera': {}, 'dialogues': []})
        self.assertFalse(any(d['code'].startswith('STORYBOARD_') and d['severity'] == 'error' for d in validate(value, 'publish')))

    def test_utterance_across_reverse_cut_preserves_words_and_sound_window(self):
        value = json.loads((root / "examples/02-drama.production.json").read_text(encoding="utf-8"))
        value.pop("prompt_detail_policy", None)
        value['storyboard_policy'] = {'version': 1}
        first, second = value['shots'][:2]
        original = copy.deepcopy(first['dialogues'][0])
        midpoint = len(original['text']) // 2
        speaker = next(c for c in value['character_registry'] if c['name'] == original['speaker_name'])
        listener = next(c for c in second['characters'] if c['id'] != speaker['id'])
        first.update(start_frame=0, end_frame=120)
        second.update(start_frame=120, end_frame=240, characters=[listener])
        first['dialogues'] = [{**original, 'character_id': speaker['id'], 'utterance_id': 'CONTINUED_LINE', 'text': original['text'][:midpoint], 'start': 96, 'end': 120}]
        second['dialogues'] = [{**original, 'character_id': speaker['id'], 'utterance_id': 'CONTINUED_LINE', 'text': original['text'][midpoint:], 'start': 0, 'end': 24}]
        value['shots'] = [first, second]
        segment = value['segments'][0]
        segment.pop("prompt_detail_policy", None)
        segment.update(shot_ids=[first['id'], second['id']], start_frame=0, end_frame=240, generation_clip_duration=10)
        value['segments'] = [segment]
        for shot, target in ((first, speaker['id']), (second, listener['id'])):
            shot['camera'].update(framing='CU', attention_subject_ids=[target], editorial_reason='Read the changing response across this continuous line')
            shot.pop('performance', None)
            shot['features']['core_emotion'] = False
        text = compile_segment(value, segment)
        self.assertIn(original['text'][:midpoint] + '<scenetrans></d>', text)
        self.assertIn('<scenetrans>' + original['text'][midpoint:], text)
        self.assertIn('During 4.000–5.000 seconds', text)
        self.assertIn('During 0.000–1.000 seconds', text)
        self.assertIn('not as narration', text)
        self.assertEqual(''.join(d['text'] for shot in value['shots'] for d in shot['dialogues']), original['text'])

    def test_registry_lookup_does_not_invent_missing_assets_or_add_media(self):
        from canvas_model_contract import continuity_input
        source = {'_canvas_compilation_scope': {}, '_canvas_continuity_asset_registry': [{'id': 'KNOWN_FOREIGN'}], 'asset_plan': [{'id': 'LOCAL', 'file': 'approved.png'}]}
        # A real scope marker is required; plain authored fields cannot enable it.
        source['_canvas_compilation_scope'] = {'scope': {'targetIds': ['SEG']}}
        before = copy.deepcopy(source)
        projected = continuity_input(source)
        self.assertEqual(projected['asset_plan'], [{'id': 'LOCAL', 'file': 'approved.png'}, {'id': 'KNOWN_FOREIGN'}])
        self.assertFalse(any(row['id'] == 'MISSING' for row in projected['asset_plan']))
        self.assertEqual(source, before)
    def test_scoped_validation_keeps_replay_context_without_output_gaps(self):
        value, segment, _ = production()
        before = copy.deepcopy(value)
        # The first Shot is context for replay, only the second is an output.
        segment['shot_ids'] = [value['shots'][1]['id']]
        segment['start_frame'] = value['shots'][1]['start_frame']
        value['_canvas_compilation_scope'] = {'scope': {'targetIds': [segment['id']]}}
        authored = copy.deepcopy(value)
        local = validation_input(value)
        self.assertEqual(value, authored)
        self.assertEqual(len(local['shots']), 1)
        self.assertEqual(local['segments'][0]['start_frame'], 0)
        self.assertEqual(local['shots'][0]['start_frame'], 0)
        self.assertEqual(local['shots'][0]['end_frame'], before['shots'][1]['end_frame'] - before['shots'][1]['start_frame'])
        # The full context ledger is preserved, rather than silently narrowed.
        self.assertEqual(local['ledger'], value['ledger'])
        value['shots'].reverse()
        reordered = validation_input(value)
        self.assertEqual(reordered['shots'][0]['id'], segment['shot_ids'][0])
        self.assertIs(validation_input(reordered), reordered)

    def test_scoped_replay_does_not_trust_a_source_report(self):
        value, _, _ = production()
        value['_canvas_compilation_scope'] = {'scope': {}}
        value['ledger'] = {'contract_version': 2, 'facts': [], 'timelines': [], 'initial': [], 'events': [], 'requirements': [], 'coverage': []}
        value['script_scenes'] = [{'id': 'SC', 'scene_id': value['shots'][0]['scene_id'],
                                  'blocks': [{'id': 'B1', 'kind': 'action', 'text': '角色抵达现场。'}]}]
        value['_canvas_validation_continuity'] = {'status': 'passed', 'final': {}, 'diagnostics': []}
        local = validation_input(value)
        self.assertEqual(local.continuity_report['status'], 'blocked')

    def test_fractional_frame_duration_is_exact_without_accepting_a_mismatch(self):
        from fractions import Fraction
        value, segment, _ = production()
        segment['shot_ids'] = [value['shots'][1]['id']]
        shot = value['shots'][1]
        shot['end_frame'] += 1
        frames = shot['end_frame'] - shot['start_frame']
        segment['generation_clip_duration'] = frames / value['fps_num']
        value['_canvas_compilation_scope'] = {'scope': {}}
        before = copy.deepcopy(value)
        local = validation_input(value)
        self.assertEqual(Fraction(local['segments'][0]['generation_clip_duration']), Fraction(frames, value['fps_num']))
        self.assertEqual(value, before)
        segment['generation_clip_duration'] += 0.1
        self.assertEqual(validation_input(value)['segments'][0]['generation_clip_duration'], segment['generation_clip_duration'])

    def test_missing_subject_blocks_source_binding_and_compiler(self):
        value, segment, _ = production()
        self.assertTrue(subject_coverage_errors(segment))
        self.assertTrue(any(item["code"] == "SUBJECT_COVERAGE_MISSING" for item in validate(value, "publish")))
        with self.assertRaisesRegex(ValueError, "SUBJECT_COVERAGE_MISSING"):
            compile_segment(value, segment)
        # Keep a recoverable draft, never grant it strict acceptance.
        self.assertIn("[Shot 1]", compile_segment(value, segment, draft=True))

    def test_subject_needs_matching_source_entity_and_each_shot(self):
        _, segment, entity = production()
        add_subject(segment, entity)
        self.assertFalse(subject_coverage_errors(segment))
        segment["subjects"][0]["shot_ids"] = [segment["shot_ids"][0]]
        self.assertTrue(subject_coverage_errors(segment))
        segment["subjects"][0]["shot_ids"] = segment["shot_ids"]
        segment["subjects"][0]["definition"] = "<Subject 1> is the operator from <Picture 9>."
        self.assertTrue(subject_coverage_errors(segment))
        segment["subjects"][0]["entity_id"] = "OTHER_OPERATOR"
        self.assertTrue(subject_coverage_errors(segment))

    def test_composition_anchor_does_not_require_subject(self):
        _, segment, _ = production()
        segment["references"][0]["role"] = "first-frame composition anchor"
        self.assertFalse(subject_coverage_errors(segment))

    def test_registered_ids_rejected_but_literals_preserved(self):
        value, segment, entity = production()
        add_subject(segment, entity)
        value["ledger"] = {"facts": [{"id": "fact-Abuse.X"}]}
        with self.assertRaisesRegex(ValueError, "INTERNAL_ID_IN_PROMPT"):
            check_source_and_text(value, segment, "Hold fact-Abuse.X at the end.")
        literal = '<d>[English] fact-Abuse.X is printed here.</d> The sign reads "fact-Abuse.X".'
        validate_model_text(literal, internal_ids(value))
        self.assertEqual(literal, '<d>[English] fact-Abuse.X is printed here.</d> The sign reads "fact-Abuse.X".')

    def test_replay_snapshot_is_not_a_prompt(self):
        shot = {"id": "SHOT_LOCAL"}
        value = {"ledger": {"contract_version": 2}, "_continuity_report": {
            "trajectories": {shot["id"]: {"end": {"F_ABUSE": "stopped", "F_EGGS": "fewer", "F_MANNER": "grievance"}}}}}
        self.assertEqual(render_continuity(shot, value), "")

    def test_local_cue_asserts_exact_state_and_keeps_complete_prose(self):
        shot = {"id": "SHOT_LOCAL", "continuity_cues": [{"fact_id": "F_HAND", "phase": "end", "value": "held",
                "description": "The woman keeps the egg basket in her right hand."}]}
        value = {"ledger": {"contract_version": 2, "facts": [{"id": "F_HAND", "allowed_values": ["held", "released"]}],
                            "requirements": [{"id": "REQ_HAND", "shot_id": shot["id"], "fact_id": "F_HAND"}]},
                 "_continuity_report": {"trajectories": {shot["id"]: {"end": {"F_HAND": "held"}}}}}
        before = copy.deepcopy(value)
        prose = render_continuity(shot, value)
        self.assertIn("The woman keeps", prose)
        self.assertNotIn("F_HAND", prose)
        self.assertEqual(value, before)
        shot["continuity_cues"][0]["value"] = "released"
        with self.assertRaisesRegex(ValueError, "CONTINUITY_CUE_STATE_MISMATCH"):
            render_continuity(shot, value)
        self.assertEqual(render_continuity(shot, value, strict=False), "")
        shot["continuity_cues"][0]["description"] = "F_HAND is released."
        with self.assertRaisesRegex(ValueError, "INTERNAL_ID_IN_PROMPT"):
            render_continuity(shot, value)

    def test_fixed_prompt_and_file_receipt_preserve_authored_content(self):
        value, segment, entity = production()
        add_subject(segment, entity)
        value["ledger"]["facts"] = [{"id": "fact-Abuse.X"}]
        before = copy.deepcopy(value)
        text = compile_segment(value, segment)
        self.assertEqual(value, before)
        self.assertIn("<Subject 1>", text.split("detailed_description:", 1)[1])
        for shot in value["shots"]:
            self.assertIn(shot["visual"], text)
            for line in shot["dialogues"]:
                self.assertIn(line["text"], text)
        refs = [{**ref, "file": str((root / "examples" / ref["file"]).resolve())} for ref in segment["references"]]
        import hashlib
        for ref in refs:
            ref["sha256"] = hashlib.sha256(pathlib.Path(ref["file"]).read_bytes()).hexdigest()
        contract = file_contract(value, segment, refs)
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "prompt.h3.txt"
            path.write_text(text, encoding="utf-8")
            self.assertEqual(validate_h3_file(path, contract)["format_pass"], "PASSED")
            path.write_text(text.replace("\n\noverall_soundscape:", "\nAt the end, retain fact-Abuse.X.\n\noverall_soundscape:"), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "INTERNAL_ID_IN_PROMPT"):
                validate_h3_file(path, contract)



class PromptDiagnosticTests(unittest.TestCase):
    def test_actual_visual_is_located_and_unused_notes_are_ignored(self):
        from canvas_prompt_diagnostics import external_context_diagnostics
        value, segment, _ = production()
        shot = next(item for item in value["shots"] if item["id"] == segment["shot_ids"][0])
        shot["visual"] += " Keep the same camera axis as the preceding segment."
        shot["notes"] = "same as above"
        diagnostics = external_context_diagnostics(value, {segment["id"]})
        located = [d for d in diagnostics if d["matchedText"] == "preceding segment"]
        self.assertTrue(located)
        self.assertEqual(located[0]["path"], "director.source.shots." + shot["id"] + ".visual")
        self.assertEqual(located[0]["targetId"], segment["id"])
        self.assertEqual(located[0]["shotId"], shot["id"])
        self.assertTrue(located[0]["blocksCompilation"])
        self.assertFalse(any("notes" in d["path"] for d in diagnostics))
        shot["visual"] = shot["visual"].replace("Keep the same camera axis as the preceding segment.", "Use an eye-level camera facing the courtyard doorway.")
        self.assertFalse(any(d["matchedText"] == "preceding segment" for d in external_context_diagnostics(value, {segment["id"]})))

    def test_rendered_clip_scan_never_recompiles_or_reads_unselected_prose(self):
        from canvas_prompt_diagnostics import external_context_diagnostics
        from unittest.mock import patch
        source = {
            "shots": [{"id": name, "visual": "Keep the preceding segment.", "notes": "as above"}
                      for name in ("A", "B")],
            "segments": [{"id": name, "shot_ids": [name]} for name in ("A", "B")],
        }
        with patch("audit_storyboard_quality.compile_segment", side_effect=AssertionError("must use rendered bytes")):
            self.assertEqual(external_context_diagnostics(source, rendered_prompts={
                "B": 'A sign reads "preceding segment". <d>as above</d>'
            }), [])
            found = external_context_diagnostics(source, rendered_prompts={"B": "Keep the preceding segment."})
        self.assertEqual([(d["targetId"], d["shotId"], d["path"]) for d in found],
                         [("B", "B", "director.source.shots.B.visual")])

    def test_literal_and_binding_origins(self):
        from canvas_prompt_diagnostics import external_context_diagnostics
        value, segment, _ = production()
        shot = next(item for item in value["shots"] if item["id"] == segment["shot_ids"][0])
        shot["visual"] += ' A sign reads "preceding segment".'
        self.assertFalse(any(d["matchedText"] == "preceding segment" for d in external_context_diagnostics(value, {segment["id"]})))
        shot["visual"] += " {{axis}}"
        value.setdefault("prompt_bindings", {})["axis"] = "Keep the same axis as the preceding segment."
        diagnostics = external_context_diagnostics(value, {segment["id"]})
        self.assertTrue(any(d["path"] == "director.source.prompt_bindings.axis" for d in diagnostics))
        value["prompt_bindings"]["axis"] = "{{nested_axis}}"
        value["prompt_bindings"]["nested_axis"] = "Use the preceding segment."
        diagnostics = external_context_diagnostics(value, {segment["id"]})
        self.assertTrue(any(d["path"] == "director.source.prompt_bindings.nested_axis" for d in diagnostics))

    def test_compiler_origin_and_shared_description(self):
        from canvas_prompt_diagnostics import external_context_diagnostics
        from unittest.mock import patch
        value, segment, _ = production()
        with patch("audit_storyboard_quality.compile_segment", return_value="Use the preceding segment."):
            diagnostics = external_context_diagnostics(value, {segment["id"]})
            self.assertEqual(diagnostics[0]["origin"], "compiler")
        shot = next(item for item in value["shots"] if item["id"] == segment["shot_ids"][0])
        shot["visual"] += " Keep the same setting as the preceding segment."
        with patch("audit_storyboard_quality.compile_segment", return_value=shot["visual"] + " Compiler instruction: use the preceding segment."):
            origins = {d["origin"] for d in external_context_diagnostics(value, {segment["id"]})}
            self.assertEqual(origins, {"source", "compiler"})
        scene = value["scene_registry"][0]
        scene["prompt_description"] += " Keep the same setting as the preceding segment."
        diagnostics = external_context_diagnostics(value)
        self.assertTrue(any(d["path"] == "director.source.scene_registry." + scene["id"] + ".prompt_description" for d in diagnostics))

class LocalShotDiagnosticsTests(unittest.TestCase):
    def test_visible_identity_and_offscreen_entry_conflict_are_locatable(self):
        from canvas_shot_diagnostics import diagnostics
        p = {'shots': [{'id': 'Q', 'start_frame': 0, 'end_frame': 24, 'prompt_contract_version': 2, 'characters': [{'id': 'A'}], 'offscreen_character_ids': ['A']}], 'segments': [{'shot_ids': ['Q'], 'references': []}]}
        errors = diagnostics(p)
        self.assertEqual({e['code'] for e in errors}, {'SHOT_IDENTITY_REFERENCE_MISSING', 'SHOT_OFFSCREEN_ENTRY_CONFLICT'})
        self.assertTrue(all(e['targetId'] == 'Q' and e['severity'] == 'error' for e in errors))
        p['shots'][0].pop('prompt_contract_version')
        self.assertTrue(all(e['severity'] == 'warning' for e in diagnostics(p)))

    def test_framing_and_post_dialogue_action_time(self):
        from canvas_shot_diagnostics import diagnostics
        p = {'shots': [{'id': 'Q', 'start_frame': 0, 'end_frame': 24, 'prompt_contract_version': 2, 'characters': [], 'camera': {'framing': 'CU'}, 'dialogues': [{'end': 23}], 'performance': {'tracks': {'gaze': {'visibility': 'Medium framing shows both people'}}, 'events': [{'start': 23, 'end': 25, 'after_dialogue': True}]}}], 'segments': []}
        self.assertEqual({e['code'] for e in diagnostics(p)}, {'SHOT_FRAMING_VISIBILITY_CONFLICT', 'SHOT_ACTION_TIME_MISSING'})

    def test_abstract_inner_state_emits_nonblocking_visualization_warning(self):
        from canvas_shot_diagnostics import diagnostics
        p = {'shots': [{'id': 'Q', 'prompt_contract_version': 2, 'visual': '灵台深处空白微弱得如同一张白纸。', 'camera': {'target': '红绡灵台深处'}}], 'segments': []}
        found = [item for item in diagnostics(p) if item['code'] == 'SHOT_ABSTRACT_VISUALIZATION_NEEDS_CUE']
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]['severity'], 'warning')
        self.assertEqual(found[0]['targetId'], 'Q')

    def test_concrete_aura_gap_suppresses_abstract_visualization_warning(self):
        from canvas_shot_diagnostics import diagnostics
        p = {'shots': [{'id': 'Q', 'prompt_contract_version': 2, 'visual': '黑红血煞在红绡眉心附近分开并持续绕行，形成一处气场缺口。', 'camera': {'target': '红绡眉心气场缺口'}}], 'segments': []}
        self.assertFalse(any(item['code'] == 'SHOT_ABSTRACT_VISUALIZATION_NEEDS_CUE' for item in diagnostics(p)))

if __name__ == "__main__":
    unittest.main()
