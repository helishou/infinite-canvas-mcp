"""Compare the bundled source validator to the existing full runtime, including invalid/scoped inputs."""
from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import shutil

ROOT = Path(__file__).resolve().parents[2]

def cases():
    ledger = dict(contract_version=2, facts=[], timelines=[dict(id="main")], initial=[], events=[], requirements=[], coverage=[])
    empty = dict(version=2, prompt_assembly=dict(version=2), ledger=ledger, shots=[], segments=[], script_scenes=[],
                 subject_registry=[], utterances=[], character_registry=[], scene_registry=[], asset_plan=[], asset_cards=[], fps_num=24, fps_den=1)
    yield "new-episode", empty, [], None
    scene = deepcopy(empty)
    scene["script_scenes"] = [{"id": "script", "scene_id": "room", "scene_name": "Room", "blocks": [{"id": "line", "kind": "action", "text": "The door closes."}]}]
    yield "native-script", scene, [], None
    planned = deepcopy(scene)
    for shot in ["a", "b"]:
        planned["shots"].append(dict(id=shot, scene_id="room", duration_frames=48, visual="The door closes.",
            timeline_id="main", story_order=len(planned["shots"]), camera=dict(framing="WS", editorial_reason="Establish the room."),
            subject_usages=[], keyframes=[], reference_requirements=[], utterance_refs=[]))
    planned["segments"] = [dict(id="clip", shot_ids=["a", "b"], mode="T2VA")]
    yield "valid-partition", planned, [], None
    broken = deepcopy(planned)
    broken["shots"][0]["duration_frames"] = 0
    broken["shots"][0]["camera"] = {}
    broken["shots"][0]["subject_usages"] = [{"subjectId": "unknown", "presentation": "visible"}]
    broken["segments"][0]["shot_ids"].reverse()
    yield "invalid-shot-and-clip", broken, [], None
    yield "invalid-scoped-a", broken, [], ["a"]
    scoped = deepcopy(planned); scoped["shots"][0]["camera"] = {}
    yield "unrelated-invalid-shot", scoped, [], ["b"]
    broken = deepcopy(planned)
    broken["utterances"] = [dict(id="line", speakerName="Narrator", text="Words", start=dict(shotId="a"), end=dict(shotId="b"))]
    broken["shots"][0]["utterance_refs"] = [dict(utteranceId="line", localStartFrame=0, localEndFrame=12, textStart=1, textEnd=2)]
    yield "broken-dialogue-coverage", broken, [], None
    broken = deepcopy(planned)
    broken["ledger"]["events"] = [dict(id="event", fact_id="missing", shot_id="a", frame=0, value="open")]
    yield "missing-continuity-reference", broken, [], None
    broken = deepcopy(planned)
    broken["version"] = 1
    yield "unsupported-source-version", broken, [], None
    broken = deepcopy(planned)
    broken["ledger"]["contract_version"] = 1
    yield "unsupported-ledger", broken, [], None
    broken = deepcopy(planned)
    broken["prompt_assembly"]["version"] = 1
    yield "unsupported-prompt-assembly", broken, [], None

    historical = json.loads((ROOT / "backend/src/server/fixtures/version-compare-real.json").read_text(encoding="utf-8"))
    for version in historical["versions"]:
        data = json.loads(version["snapshotJson"])
        director = data.get("director")
        if not director or director.get("source", {}).get("prompt_assembly", {}).get("version") != 2:
            continue
        source, artifacts = director["source"], director.get("artifacts", [])
        label = f"history-{version['version']}"
        yield label, source, artifacts, None
        if source.get("shots"):
            yield label + "-scoped", source, artifacts, [source["shots"][0]["id"]]
        # Corrupt only the source evidence in a copy, never the archived fixture.
        if any(artifact.get("status") == "ready" and (artifact.get("receipt") or {}).get("sourceMap") for artifact in artifacts):
            broken_artifacts = deepcopy(artifacts)
            for artifact in broken_artifacts:
                if artifact.get("status") == "ready" and (artifact.get("receipt") or {}).get("sourceMap"):
                    artifact["receipt"]["sourceMap"]["promptHash"] = "0" * 64
            yield label + "-invalid-artifact", source, broken_artifacts, None

def run(directory, name, request):
    native = name == "validate-source.py"
    flags = ["-I", "-B", "-X", "utf8"] if native else ["-B", "-s", "-X", "utf8"]
    result = subprocess.run([sys.executable, *flags, name], cwd=directory,
                            input=json.dumps(request, ensure_ascii=False).encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env={**os.environ, "PYTHONPATH": "", "PYTHONHASHSEED": "0"}, check=False)
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace"))
    response = json.loads(result.stdout)
    if native:
        assert response["validatorIdentity"]["kind"] == "canvas-bundled-source-validator"
        assert response["validatorIdentity"]["formatVersion"] == 1
        assert response["validatorIdentity"]["manifestHash"] == __import__("hashlib").sha256((directory / "manifest.json").read_bytes()).hexdigest()
    return sorted(json.dumps(item, sort_keys=True, ensure_ascii=False) for item in response["diagnostics"])


def main():
    oracle = Path(sys.argv[1]).resolve() / "scripts"
    native = ROOT / "canvas-agent/dist/bundled-production-validator"
    # Re-run the candidate away from the source checkout with no active package.
    # Even PYTHONPATH cannot inject modules into the isolated entry point.
    with tempfile.TemporaryDirectory(prefix="canvas-bundle-isolated-") as temporary:
        isolated = Path(temporary) / "validator"
        shutil.copytree(native, isolated)
        request = dict(source=next(cases())[1], stage="edit", artifacts=[])
        previous = os.environ.get("INFINITE_CANVAS_ACHENG_HOME")
        os.environ["INFINITE_CANVAS_ACHENG_HOME"] = str(Path(temporary) / "absent")
        try:
            assert run(isolated, "validate-source.py", request) == []
            with (isolated / "continuity_v2.py").open("a", encoding="utf-8") as f:
                f.write("\n# corruption")
            failure = subprocess.run([sys.executable, "-I", "-B", "validate-source.py"], cwd=isolated,
                                     input=json.dumps(request).encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            assert failure.returncode != 0 and b"Bundled source validator file has changed" in failure.stderr
        finally:
            if previous is None:
                del os.environ["INFINITE_CANVAS_ACHENG_HOME"]
            else:
                os.environ["INFINITE_CANVAS_ACHENG_HOME"] = previous
    count = 0
    for label, source, artifacts, scope in cases():
        source = deepcopy(source)
        if scope:
            source["_canvas_source_validation_scope"] = {"shotIds": scope}
        for stage in ("edit", "publish", "generate"):
            request = dict(source=source, artifacts=artifacts, stage=stage)
            expected = run(oracle, "canvas_source_contract.py", request)
            actual = run(native, "validate-source.py", request)
            if actual != expected:
                raise AssertionError(f"{label}/{stage}:\nMissing diagnostics: {sorted(set(expected) - set(actual))}\nExtra diagnostics: {sorted(set(actual) - set(expected))}")
            if label == "new-episode":
                assert not actual, f"{label}/{stage}: unexpected diagnostics"
            if label.endswith("-invalid-artifact"):
                assert any("PROMPT_SOURCE_MAP_INVALID" in item for item in actual)
            if label.startswith("unsupported-"):
                assert any("UNSUPPORTED_PRODUCTION_FORMAT" in item for item in actual)
            if label == "invalid-shot-and-clip":
                assert any("duration_frames" in item for item in actual)
                assert any("ordered contiguous partition" in item for item in actual)
            count += 1
    print(f"Native/oracle diagnostic parity: {count}/{count} requests; isolated deployment and corrupt-file guard passed")

if __name__ == "__main__":
    main()
