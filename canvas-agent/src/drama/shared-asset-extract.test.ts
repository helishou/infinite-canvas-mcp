import test from "node:test";
import assert from "node:assert/strict";
import { buildSharedAssetExtractPrompt, parseSharedAssetExtract } from "./asset-extract.js";
const catalog = [
    { assetId: "scene-a", kind: "scene" as const, name: "办公室", aliases: ["卫生室"], description: "白墙医疗器械", sourceRole: "canonical" as const, sourceProjectId: "shared", sourceNodeId: "node-a", sourceRevision: 1 },
    { assetId: "scene-b", kind: "scene" as const, name: "办公室", description: "村委会", sourceRole: "canonical" as const, sourceProjectId: "shared", sourceNodeId: "node-b", sourceRevision: 2 },
    { assetId: "unresolved", kind: "scene" as const, name: "医院", sourceRole: "unresolved" as const, sourceProjectId: "shared", sourceNodeId: "node-c", sourceRevision: 9 },
];
const row = { name: "卫生室", appearance: "白墙", sharedAssetId: "scene-a", identityDecision: "reuse", identityEvidence: "原文医生拿出器械" };
const response = (scenes: any[]) => JSON.stringify({ characters: [], scenes, props: [] });
test("semantic selection exposes canonical IDs, distinguishes same-name scenes and keeps episode wording", () => {
    const p = buildSharedAssetExtractPrompt({chapterTitle:"第三集", synopsis:"医生在卫生室检查病人"}, catalog);
    assert.match(p.user, /scene-a/); assert.match(p.user, /白墙医疗器械/);
    assert.equal(parseSharedAssetExtract(response([row]),catalog)[0].sharedAssetId,"scene-a");
    assert.equal(parseSharedAssetExtract(response([{...row, sharedAssetId:"scene-b"}]),catalog)[0].sharedAssetId,"scene-b");
});
test("unknown, unresolved, wrong-kind, ambiguous, missing decision and duplicated identity never create a guessed asset", () => {
    for (const id of ["fake", "unresolved"]) assert.throws(()=>parseSharedAssetExtract(response([{...row,sharedAssetId:id}]),catalog),/SHARED_SOURCE_UNVERIFIED/);
    assert.throws(()=>parseSharedAssetExtract(JSON.stringify({characters:[row], scenes:[], props:[]}),catalog),/SHARED_SOURCE_UNVERIFIED/);
    assert.throws(()=>parseSharedAssetExtract(response([{...row,sharedAssetId:null,identityDecision:"ambiguous"}]),catalog),/SHARED_SOURCE_AMBIGUOUS/);
    assert.throws(()=>parseSharedAssetExtract(response([{...row,identityDecision:undefined}]),catalog),/ASSET_COVERAGE_INCOMPLETE/);
    assert.throws(()=>parseSharedAssetExtract(response([row,{...row,name:"诊室"}]),catalog),/ASSET_COVERAGE_AMBIGUOUS/);
    const fresh = parseSharedAssetExtract(response([{...row,name:"学校",sharedAssetId:null,identityDecision:"new"}]),catalog);
    assert.equal(fresh[0].sharedAssetId,null);
    assert.deepEqual(parseSharedAssetExtract(response([]),catalog),[]);
});
test("explicit identity decision resolves ambiguous assets without guessing by name", () => {
    const ambiguous = response([{ ...row, sharedAssetId: null, identityDecision: "ambiguous", identityEvidence: "两个候选均不确认" }]);
    assert.throws(() => parseSharedAssetExtract(ambiguous, catalog), /SHARED_SOURCE_AMBIGUOUS/);
    const decided = parseSharedAssetExtract(ambiguous, catalog, { "scene:卫生室": { decision: "new", evidence: "视觉核验两个候选均非同一实体" } });
    assert.equal(decided[0].sharedAssetId, null);
    assert.match(decided[0].identityEvidence, /视觉核验/);
    const reused = parseSharedAssetExtract(ambiguous, catalog, { "scene:卫生室": { decision: "reuse", sharedAssetId: "scene-b" } });
    assert.equal(reused[0].sharedAssetId, "scene-b");
    assert.throws(() => parseSharedAssetExtract(ambiguous, catalog, { "scene:卫生室": { decision: "reuse", sharedAssetId: "fake" } }), /SHARED_SOURCE_UNVERIFIED/);
    assert.equal(parseSharedAssetExtract(response([row]), catalog, { "scene:卫生室": { decision: "reuse", sharedAssetId: "scene-a" } })[0].sharedAssetId, "scene-a");
    assert.throws(() => parseSharedAssetExtract(response([row]), catalog, { "scene:卫生室": { decision: "new" } }), /SHARED_SOURCE_DECISION_CONFLICT/);
});
test("default evidence records explicit identity choice", () => {
    const ambiguous = response([{ ...row, sharedAssetId: null, identityDecision: "ambiguous", identityEvidence: "两个候选均不确认" }]);
    assert.match(parseSharedAssetExtract(ambiguous, catalog, { "scene:卫生室": { decision: "new" } })[0].identityEvidence, /明确身份选择/);
});
