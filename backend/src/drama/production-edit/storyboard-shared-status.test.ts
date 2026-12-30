import assert from "node:assert/strict";
import test from "node:test";

import { directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";

const base = () => ({
  contractVersion: 1, schemaVersion: 1, modules: {}, sourceHash: "a".repeat(64),
  sourceValidator: { kind: "canvas-bundled-source-validator", formatVersion: 1, manifestHash: "a".repeat(64) },
  assets: {}, shotInputs: {}, boundaries: [], artifacts: [],
  source: {
    version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
    asset_plan: [], character_registry: [], scene_registry: [], subject_registry: [],
    shots: [], segments: [], script_scenes: [],
  },
});

test("共享源真图同步写入 director.assets 的合法枚举为 generated，而非 ready", () => {
  const ready = directorProductionSchema.safeParse({ ...base(), assets: { A: { version: "v1", status: "ready" } } });
  const generated = directorProductionSchema.safeParse({ ...base(), assets: { A: { version: "v1", status: "generated" } } });
  assert.equal(ready.success, false);
  assert.ok(ready.error?.issues.some(issue => issue.path[0] === "assets"));
  assert.equal(generated.success, true);
});
