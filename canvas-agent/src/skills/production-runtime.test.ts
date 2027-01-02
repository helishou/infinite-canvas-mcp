import assert from "node:assert/strict";
import test from "node:test";

import { getProductionContract, resolveProductionPythonAsync, runProductionPythonAsync } from "./production-runtime.js";
import { productionOperationContract } from "../drama/production-validation.js";

test("native operation contracts remain discoverable without a director bundle", () => {
    const guide = getProductionContract();
    assert.equal(guide.engine, null);
    assert.ok(guide.queryGuide!.availableOperationTypes.includes("set_episode_story_beats"));
    assert.ok(!guide.queryGuide!.availableOperationTypes.includes("set_final_cutpoint_review"), "do not advertise a retired operation");
    assert.deepEqual(guide.queryGuide!.availableModuleIds, []);
    assert.equal(guide.contractHash, undefined);

    const result = getProductionContract(undefined, "set_episode_story_beats");
    assert.deepEqual(result.jsonSchema, productionOperationContract("set_episode_story_beats").jsonSchema);
    assert.equal(result.operations?.[0].example.type, "set_episode_story_beats");
    assert.equal(result.engine, null);
    assert.match(result.contractHash!, /^[0-9a-f]{64}$/);
    assert.equal(getProductionContract(undefined, "set_episode_story_beats").contractHash, result.contractHash);
    assert.notEqual(getProductionContract(undefined, "set_director_story_beats").contractHash, result.contractHash);
    assert.throws(() => getProductionContract(undefined, "not-a-production-op"), /Unknown production operation/);
    // 外部运行包的模块与包内源合同已移除：显式读取给出清晰错误而不是回退旧路径。
    assert.throws(() => getProductionContract(undefined, undefined, "shots"), { code: "ENOENT" });
    assert.throws(() => getProductionContract(undefined, "set_episode_story_beats", undefined, { sourceContract: true }), { code: "ENOENT" });
    // 已废弃的 runtimeId 参数被忽略，不再解析任何 active.json。
    assert.equal(getProductionContract("historical-runtime-id").engine, null);
});

test("production Python async resolver and runner do not block the event loop", async () => {
    const python = await resolveProductionPythonAsync();
    assert.ok(python);
    let heartbeats = 0;
    const timer = setInterval(() => { heartbeats += 1; }, 5);
    try {
        const output = await runProductionPythonAsync(["-c", "import time; time.sleep(0.15); print('async-ok')"], { windowsHide: true, encoding: "utf8" });
        assert.equal(output.trim(), "async-ok");
        assert.ok(heartbeats >= 5, `event-loop heartbeat ran only ${heartbeats} times during the child process`);
    } finally { clearInterval(timer); }
});

test("production Python async runner forwards stdin and preserves non-zero exits", async () => {
    const output = await runProductionPythonAsync(["-c", "import sys; print(sys.stdin.read())"], { windowsHide: true, encoding: "utf8", input: "stdin-ok" });
    assert.equal(output.trim(), "stdin-ok");
    await assert.rejects(
        runProductionPythonAsync(["-c", "import sys; print('failed', file=sys.stderr); raise SystemExit(7)"], { windowsHide: true, encoding: "utf8" }),
        (error: any) => error.code === 7 && String(error.stderr).includes("failed"),
    );
});
