import assert from "node:assert/strict";
import test from "node:test";
import { sharedAssetScanBatches } from "./shared-asset-scan.js";
test("bounded whole manuscript scan covers every code point, preserves chapter order and stable batch identity",()=>{
  const chapters=[{id:"1",title:"一",body:"甲。乙\n丙丁𠮷戊。己"},{id:"2",title:"二",body:"第二章"}];
  const batches=sharedAssetScanBatches(chapters,5);
  assert.ok(batches.every(batch=>Array.from(batch.text).length<=5));
  for(const ch of chapters)assert.equal(batches.filter(b=>b.chapterId===ch.id).map(b=>b.text).join(""),ch.body);
  assert.deepEqual(batches,sharedAssetScanBatches(chapters,5));
  const changed=sharedAssetScanBatches([{...chapters[0],body:chapters[0].body+"新"},chapters[1]],5);
  assert.equal(changed.at(-1)?.id,batches.at(-1)?.id);
  assert.throws(()=>sharedAssetScanBatches([chapters[0],chapters[0]],5),/ASSET_COVERAGE_INCOMPLETE/);
});
