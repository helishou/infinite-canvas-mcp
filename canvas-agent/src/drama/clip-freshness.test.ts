import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { clipPromptFreshness } from "./clip-freshness.js";
import type { DirectorProduction } from "./production-contract.js";

const prompt = "integrated_multimodal_description:\n[Shot 1] Fixed shot.\n";
const promptHash = createHash("sha256").update(prompt).digest("hex");
const engine = { commit: "a".repeat(40), patchVersion: "test", runtimeId: "runtime", version: "4.3.9", compilerHashes: { h3: "h3", image: "image" } };
const artifact = (overrides: Record<string, unknown> = {}) => ({ id: "ARTIFACT", targetId: "SEG", kind: "h3", prompt, sha256: promptHash, sourceHash: "source", status: "ready",
    references: [], receipt: { sourceHash: "source", promptHash, engineRuntimeId: "runtime", engine }, ...overrides });
const director = (artifacts: unknown[] = [artifact()]) => ({ sourceHash: "source", engine, artifacts }) as unknown as DirectorProduction;

test("a Clip that applied the current artifact is current", () => {
    assert.deepEqual(clipPromptFreshness(director(), { segmentId: "SEG", projection: { artifactId: "ARTIFACT", promptHash } }), { state: "compiled_current", artifactId: "ARTIFACT", promptHash });
});

test("a Clip still pointing at an older artifact must be re-applied", () => {
    const freshness = clipPromptFreshness(director(), { segmentId: "SEG", projection: { artifactId: "OLD", promptHash: "old" } });
    assert.equal(freshness.state, "compiled_stale");
    if (freshness.state === "compiled_stale") assert.equal(freshness.staleReason, "clip_not_applied");
});

test("a stale artifact blocks even when the Clip projection matches it", () => {
    const freshness = clipPromptFreshness(director([artifact({ status: "stale" })]), { segmentId: "SEG", projection: { artifactId: "ARTIFACT", promptHash } });
    assert.equal(freshness.state, "compiled_stale");
    if (freshness.state === "compiled_stale") assert.equal(freshness.staleReason, "artifact_stale");
});

test("a missing artifact blocks with its own reason", () => {
    const freshness = clipPromptFreshness(director([]), { segmentId: "SEG", projection: { artifactId: "ARTIFACT" } });
    assert.equal(freshness.state, "compiled_stale");
    if (freshness.state === "compiled_stale") assert.equal(freshness.staleReason, "artifact_missing");
});


test("assembled cut has independent input freshness; exact old-input takes not new generation", async () => {
    const { episodeFinalInputSummary } = await import("./clip-freshness.js");
    const rows = Array.from({length:9}, (_,i)=>({targetId:`target-${i}`,nodeId:"node",segmentId:`physical-${i}`,storageKey:`video:${i}`,generationLogId:`log-${i}`,inputOutdated:true,duration:5}));
    const final = {storageKey:"video:final",stale:false,clipManifest:{version:1,clips:rows}};
    assert.deepEqual(episodeFinalInputSummary(final, rows), {total:9,selected:9,outdated:9,hasFinal:true,assembly:"selection_matched"});
    assert.equal(episodeFinalInputSummary(final, [...rows.slice(0,8),{...rows[8],generationLogId:"other"}]).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(final, [...rows.slice(0,8),{...rows[8],duration:6}]).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(final, [...rows].reverse()).assembly,"unverified");
    assert.equal(episodeFinalInputSummary({storageKey:"video:final"},rows).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(null,rows).assembly,"missing");
    assert.equal(episodeFinalInputSummary({...final,stale:true},rows).assembly,"stale");
    assert.equal(episodeFinalInputSummary(final,rows.map(row=>({...row,inputOutdated:false}))).outdated,0);
    assert.equal(episodeFinalInputSummary(final,rows.map(row=>({...row,generationLogId:undefined}))).assembly,"unverified");
});


test("mixed generation and postprocessed selections require the exact same take and digest", async () => {
    const {episodeFinalInputSummary} = await import("./clip-freshness.js");
    const rows = Array.from({length:9}, (_,i)=>({targetId:`target-${i}`,nodeId:"node",segmentId:`physical-${i}`,storageKey:`video:${i}`,duration:5,
        ...(i<7 ? {generationLogId:`log-${i}`} : {takeVersion:5,takeSha256:"ab".repeat(32)}),inputOutdated:i<7}));
    const final = {storageKey:"video:final",stale:false,clipManifest:{version:1,clips:rows}};
    assert.equal(episodeFinalInputSummary(final,rows).assembly,"selection_matched");
    assert.equal(episodeFinalInputSummary(final,rows).outdated,7);
    assert.equal(episodeFinalInputSummary(final,[...rows.slice(0,8),{...rows[8],takeVersion:6}]).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(final,[...rows.slice(0,8),{...rows[8],takeSha256:"dc".repeat(32)}]).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(final,[...rows.slice(0,8),{...rows[8],takeSha256:undefined}]).assembly,"unverified");
});

test("a frozen inherited manifest matches only its exact reverified receipt", async () => {
    const {episodeFinalInputSummary} = await import("./clip-freshness.js");
    const inherited={sourceEpisodeId:"ep-source",sourceProjectId:"canvas-source",sourceNodeId:"node-source",sourceSegmentId:"seg-source",sourceTargetId:"clip",sourceVersion:4,sourceTaskId:"source-task",sha256:"aa".repeat(32),operationId:"split"};
    const clip={targetId:"clip",nodeId:"node",segmentId:"seg",storageKey:"video:one",duration:4.25,generationLogId:"log"};
    const final={storageKey:"video:final",clipManifest:{version:1,clips:[{...clip,inherited}]}};
    assert.equal(episodeFinalInputSummary(final,[clip]).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(final,[{...clip,provenance:{state:"inherited_verified",eligible:true,inherited}}]).assembly,"selection_matched");
    assert.equal(episodeFinalInputSummary(final,[{...clip,provenance:{state:"rejected",eligible:false,inherited}}]).assembly,"unverified");
    assert.equal(episodeFinalInputSummary(final,[{...clip,provenance:{state:"inherited_verified",eligible:true,inherited:{...inherited,operationId:"changed"}}}]).assembly,"unverified");
});
