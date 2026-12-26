import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProductionContract } from "./acheng.js";
import { productionOperationContract } from "../drama/production-validation.js";

test("native operation contracts remain discoverable without a director bundle, but runtime inspection still requires it", t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "native-production-contract-"));
    const previous = process.env.INFINITE_CANVAS_ACHENG_HOME;
    process.env.INFINITE_CANVAS_ACHENG_HOME = home;
    t.after(() => {
        if (previous === undefined) delete process.env.INFINITE_CANVAS_ACHENG_HOME; else process.env.INFINITE_CANVAS_ACHENG_HOME = previous;
        fs.rmSync(home, { recursive: true, force: true });
    });
    const guide = getProductionContract();
    assert.equal(guide.engine, null);
    assert.ok(guide.queryGuide!.availableOperationTypes.includes("set_episode_story_beats"));
    assert.ok(!guide.queryGuide!.availableOperationTypes.includes("set_final_cutpoint_review"), "do not advertise a retired operation");
    assert.deepEqual(guide.queryGuide!.availableModuleIds, []);
    assert.equal(guide.contractHash, undefined);
    const read = () => getProductionContract(undefined, "set_episode_story_beats");
    const result = read();
    assert.deepEqual(result.jsonSchema, productionOperationContract("set_episode_story_beats").jsonSchema);
    assert.equal(result.operations?.[0].example.type, "set_episode_story_beats");
    assert.equal(result.engine, null);
    assert.match(result.contractHash!, /^[0-9a-f]{64}$/);
    assert.equal(read().contractHash, result.contractHash);
    assert.notEqual(getProductionContract(undefined, "set_director_story_beats").contractHash, result.contractHash);
    assert.throws(() => getProductionContract(undefined, "not-a-production-op"), /Unknown production operation/);
    assert.throws(() => getProductionContract(undefined, undefined, "shots"), { code: "ENOENT" });
    assert.throws(() => getProductionContract(undefined, "set_episode_story_beats", undefined, {sourceContract: true}), { code: "ENOENT" });

    // A usable installation still discloses its own modules and source contract.
    const base = path.join(home, "skill-runtimes", "acheng-director");
    const commit = "a".repeat(40), patchVersion = "b".repeat(16), runtimeId = `${commit}-${patchVersion}`;
    const directory = path.join(base, "versions", runtimeId), moduleFile = "shots.md";
    fs.mkdirSync(path.join(directory, "data"), { recursive: true });
    const files = {
        "data/module-registry.json": JSON.stringify({ modules: [
            { id: "shots", enabled: true, entry: moduleFile, reads: [] },
            { id: "assets", enabled: false, entry: "assets.md", reads: [] },
        ] }),
        "canvas-source-contract.json": JSON.stringify({ ref2vaMaximumWords: 1200 }),
        [moduleFile]: "Installed module instructions.",
    };
    for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), value);
    const identity = { runtimeId, commit, patchVersion, version: "fixture" };
    fs.writeFileSync(path.join(directory, "canvas-engine.json"), JSON.stringify({ ...identity,
        files: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, createHash("sha256").update(value).digest("hex")])) }));
    fs.writeFileSync(path.join(base, "active.json"), JSON.stringify({ active: { ...identity, path: directory } }));
    assert.deepEqual(getProductionContract().queryGuide!.availableModuleIds, ["shots"]);
    assert.deepEqual(read().engine, identity);
    assert.deepEqual(read().jsonSchema, result.jsonSchema);
    assert.throws(() => getProductionContract(undefined, undefined, "assets"), /disabled/);
    assert.equal(getProductionContract(undefined, undefined, "shots").module?.files[0].path, moduleFile);
    assert.deepEqual(getProductionContract(undefined, "set_episode_story_beats", undefined, {sourceContract: true}).sourceContract, { ref2vaMaximumWords: 1200 });

    // An invalid, dangling or tampered installation is never silently treated as absent.
    fs.appendFileSync(path.join(directory, moduleFile), " modified");
    assert.throws(read, /运行版本已改变/);
    fs.unlinkSync(path.join(directory, "canvas-engine.json"));
    assert.throws(read, { code: "ENOENT" });
    fs.writeFileSync(path.join(base, "active.json"), "{invalid");
    assert.throws(read, SyntaxError);
});
