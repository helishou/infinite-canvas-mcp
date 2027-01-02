import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { bindAsset } from "./subjects.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ic-bind-asset-"));
  const file = join(dir, "ref.png");
  writeFileSync(file, "fake-image-bytes");
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function context(file: string) {
  const sha256 = "a".repeat(64);
  const node = {
    id: "prop-node",
    type: "prop",
    metadata: {
      storageKey: "image:prop-1",
      propImage: { storageKey: "image:prop-1", generationTaskId: "task-1" },
    },
  };
  return {
    sha256,
    node,
    ctx: {
      sourceVersion: 1,
      mediaHash: () => sha256,
      canvasNode: () => node,
      db: { getMediaFile: (key: string) => key === "image:prop-1" ? { storageKey: key, filePath: file } : null },
    } as any,
  };
}

function draft(assets: Record<string, any>) {
  return {
    director: {
      assets,
      source: { asset_plan: [{ asset_id: "A1", version: "v1" }], subject_registry: [], shots: [] },
      shotInputs: {},
    },
  } as any;
}

test("bindAsset 同节点但缺 storageKey 时按归档媒体自愈", () => {
  const { file, cleanup } = setup();
  try {
    const { ctx, sha256 } = context(file);
    const data = draft({ A1: { nodeId: "prop-node", version: "v1", status: "planned", selectedResult: { keep: true } } });
    bindAsset(data, { assetId: "A1", nodeId: "prop-node" } as any, ctx);
    assert.deepEqual(data.director.assets.A1, {
      nodeId: "prop-node", version: "v1", status: "generated", selectedResult: { keep: true },
      storageKey: "image:prop-1", sha256,
    });
  } finally { cleanup(); }
});

test("bindAsset 已同步的同节点重复绑定保持 no-op", () => {
  const { file, cleanup } = setup();
  try {
    const { ctx, sha256 } = context(file);
    const before = { nodeId: "prop-node", version: "v1", status: "generated", storageKey: "image:prop-1", sha256, evidence: "已核验" };
    const data = draft({ A1: before });
    bindAsset(data, { assetId: "A1", nodeId: "prop-node" } as any, ctx);
    assert.deepEqual(data.director.assets.A1, before);
  } finally { cleanup(); }
});

test("bindAsset 归档媒体变更后刷新摘要", () => {
  const { file, cleanup } = setup();
  try {
    const { ctx, sha256 } = context(file);
    const data = draft({ A1: { nodeId: "prop-node", version: "v1", status: "generated", storageKey: "image:old", sha256: "b".repeat(64) } });
    bindAsset(data, { assetId: "A1", nodeId: "prop-node" } as any, ctx);
    assert.equal(data.director.assets.A1.storageKey, "image:prop-1");
    assert.equal(data.director.assets.A1.sha256, sha256);
  } finally { cleanup(); }
});
