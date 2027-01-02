import assert from "node:assert/strict";
import test from "node:test";

import { alignStoryboardSceneAssets } from "./storyboard.js";

test("分镜桥接不把内部稳定 ID 写进 scene_registry.name", () => {
  const director = {
    assets: {},
    shotInputs: {},
    source: {
      asset_plan: [],
      character_registry: [], scene_registry: [], subject_registry: [],
      script_scenes: [{ id: "occ-1", scene_id: "env-1gmjbod", scene_name: "长阶尽头" }],
      shots: [], segments: [],
    },
  };
  const ctx = {
    owner: { kind: "episode", id: "ep" },
    db: { getCanvasProject: () => ({ nodes: [] }) },
    canvasId: () => "canvas-ep",
  };
  alignStoryboardSceneAssets(director as never, {
    sceneId: "entity-scene-1m67vw3",
    shots: [{ id: "sh-1", scene_id: "entity-scene-1m67vw3", imagePrompt: "冷青晨光" }],
  } as never, ctx as never);
  assert.equal((director.source.scene_registry as any[]).length, 0);
  assert.equal((director.source.asset_plan as any[]).filter(row => String(row.name || row.asset_name || "").includes("entity-scene-")).length, 0);
});
