import assert from "node:assert/strict";
import test from "node:test";

import { startFinalComposition } from "./final-compose-trigger.js";

function fixture() {
  let handler: ((event: Record<string, unknown>) => void) | undefined;
  let selection = "video:clip8-only";
  const calls: string[] = [];
  const ports = {
    db: {
      getDramaEpisode: () => ({ id: "ep", dramaId: "d", canvasId: "canvas" }),
      getDramaEpisodeByCanvasId: () => ({ id: "ep", dramaId: "d", canvasId: "canvas" }),
      db: { prepare: () => ({ get: () => undefined }) },
    },
    pipeline: {
      get: () => ({ status: "running" }),
      episodeRenderPending: () => false,
      failedRepairBatchMembers: () => [],
      listJobs: () => [],
      jobPayload: () => ({}),
      scopedRenders: () => [],
      listEpisodeSegmentJobs: () => [],
    },
    composer: { recomposeIfStale: async () => {
      calls.push(selection);
      return { status: "composed" as const, episodeId: "ep", storageKey: "final", at: "", videos: 9 };
    } },
    events: { subscribe: (fn: (event: Record<string, unknown>) => void) => { handler = fn; return () => {}; } },
    onError: () => {},
  };
  return { ports, emit: (event: Record<string, unknown>) => handler?.(event), setSelection: (v: string) => { selection = v; }, calls };
}

const canvasUpdate = (storageKey: string) => ({
  type: "canvas.updated",
  entityId: "canvas",
  payload: { operations: [{ type: "update_h3_segment", patch: { resultStorageKey: storageKey } }] },
});

test("连续采纳多个修正 take 只触发一次合成，并读取合并后的最终选片", async () => {
  const prev = process.env.IC_FINAL_COMPOSE_COALESCE_MS;
  process.env.IC_FINAL_COMPOSE_COALESCE_MS = "200";
  const f = fixture();
  const trigger = startFinalComposition(f.ports as never);
  try {
    f.emit(canvasUpdate("video:fix8"));
    await new Promise(resolve => setTimeout(resolve, 40));
    f.setSelection("video:fix8+fix9");
    f.emit(canvasUpdate("video:fix9"));
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual(f.calls, ["video:fix8+fix9"]);
  } finally {
    trigger.stop();
    if (prev === undefined) delete process.env.IC_FINAL_COMPOSE_COALESCE_MS;
    else process.env.IC_FINAL_COMPOSE_COALESCE_MS = prev;
  }
});


test("连续审片模式不因选片变化、完成事件或启动积压而自动合成", async () => {
  const f = fixture();
  const trigger = startFinalComposition({...f.ports, enabled:false} as never);
  try {
    f.emit(canvasUpdate("video:fix8"));
    f.emit({type:"production.segment-video.settled",entityId:"ep"});
    trigger.request("ep");
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.calls,[]);
  } finally {trigger.stop();}
});
