import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.resolve(root, "..", "scripts", "acheng");
const vendor = path.join(root, "native-validator", "vendor");
const dest = path.join(root, "dist", "bundled-production-validator");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const sources = {
    "validate-source.py": path.join(root, "native-validator", "validate-source.py"),
    "source_contract.py": path.join(sourceRoot, "source-contract.py"),
    "canvas_subject_prompt_v2.py": path.join(sourceRoot, "canvas_subject_prompt_v2.py"),
    "canvas_model_contract.py": path.join(sourceRoot, "model-contract.py"),
    "continuity_v2.py": path.join(vendor, "continuity_v2.py"),
    "LICENSE": path.join(vendor, "LICENSE"),
    "NOTICE": path.join(vendor, "NOTICE"),
    "PROVENANCE.md": path.join(vendor, "PROVENANCE.md"),
};
const contents = Object.fromEntries(Object.entries(sources).map(([file, location]) => [file, fs.readFileSync(location)]));
if (hash(contents["continuity_v2.py"]) !== "17d10d2032d9193eebc9be3eff856c17ec8f7aea36d8b35e3c2dde4146dfc0d5")
    throw new Error("Bundled continuity dependency changed; review provenance and update parity evidence before publishing");
// Package dist already ships in npm and the backend deployment image.
fs.mkdirSync(dest, {recursive: true});
const destination = fs.realpathSync(dest);
if (destination !== path.join(fs.realpathSync(root), "dist", "bundled-production-validator"))
    throw new Error("Native validator output must remain inside the package");
for (const [file, bytes] of Object.entries(contents)) {
    const target = path.join(dest, file);
    if (fs.lstatSync(target, {throwIfNoEntry: false})?.isSymbolicLink()) throw new Error("Unexpected link in native validator output: " + file);
    fs.writeFileSync(target, bytes);
}
if (fs.lstatSync(path.join(dest, "manifest.json"), {throwIfNoEntry: false})?.isSymbolicLink())
    throw new Error("Unexpected link in native validator manifest");
const files = Object.fromEntries(Object.entries(contents).map(([file, bytes]) => [file, hash(bytes)]));
fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify({ version: 1, files }, null, 2));
