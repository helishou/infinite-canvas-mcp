"""Bundled diagnostic entry point. The host invokes Python with -I and -B."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys

if not sys.flags.isolated:
    raise RuntimeError("Bundled source validator requires Python isolated mode (-I)")
directory = Path(__file__).resolve().parent
os.chdir(directory)
required = {"source_contract.py", "canvas_subject_prompt_v2.py", "canvas_model_contract.py",
            "continuity_v2.py", "LICENSE", "NOTICE", "PROVENANCE.md", "validate-source.py"}
manifest_bytes = (directory / "manifest.json").read_bytes()
manifest = json.loads(manifest_bytes)
if manifest.get("version") != 1 or set(manifest.get("files", {})) != required:
    raise ValueError("Invalid bundled source validator manifest")
for name, expected in manifest["files"].items():
    target = directory / name
    if target.is_symlink() or hashlib.sha256(target.read_bytes()).hexdigest() != expected:
        raise ValueError("Bundled source validator file has changed: " + name)

request = json.load(sys.stdin)
if request.get("action") not in (None, "continuity") or request.get("stage", "edit") not in ("edit", "publish", "generate"):
    raise ValueError("Expected a source-validation request")
# -I removes the script directory from sys.path; opt back in only after checking the manifest.
sys.path.insert(0, str(directory))
if request.get("action") == "continuity":
    from continuity_v2 import audit
    response = audit(request.get("source", {}), request.get("target_ids"))
else:
    from source_contract import main
    sys.stdin = io.StringIO(json.dumps(request))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        main()
    response = json.loads(out.getvalue())
response["validatorIdentity"] = {
    "kind": "canvas-bundled-source-validator",
    "formatVersion": manifest["version"],
    "manifestHash": hashlib.sha256(manifest_bytes).hexdigest(),
}
print(json.dumps(response, ensure_ascii=False))
