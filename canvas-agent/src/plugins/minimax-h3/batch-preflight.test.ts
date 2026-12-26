import assert from "node:assert/strict";
import test from "node:test";
import { pluginMcp } from "./mcp.js";
import { summarizeBatchPreflight } from "../../canvas/generation-contract.js";

test("H3 preview exposes partial readiness and paginates the complete diagnostic set", async () => {
    const readyTargets = [{ nodeId: "n", segmentId: "ready" }];
    const blockedTargets = Array.from({ length: 62 }, (_, i) => ({ nodeId: "n", segmentId: "blocked", code: `issue-${i}`, message: "Reason" }));
    const reusedTargets = [{ nodeId: "n", segmentId: "reused" }];
    let planHash = "first";
    const handlers = pluginMcp.createHandler({
        backend: { previewH3Generation: async () => ({ ready: false, batch: summarizeBatchPreflight(1, 1), revision: 7, planHash,
            readyTargets, reusedTargets, blockedTargets, diagnostics: blockedTargets, clips: [...readyTargets, blockedTargets[0]] }) },
    } as unknown as Parameters<typeof pluginMcp.createHandler>[0]);
    const invoke = (input: Record<string, unknown>) => handlers.h3_preview_run!({ projectId: "p", ...input }) as Promise<any>;
    const summary = await invoke({});
    assert.equal(summary.batch.status, "partial");
    assert.equal(summary.ready, false);
    assert.equal(summary.targetCount, 2);
    assert.equal(summary.blockedTargetCount, 1);
    assert.equal(summary.diagnosticCount, 62);
    assert.equal(summary.blockedTargets, undefined);
    const rows = [];
    let cursor = null;
    do {
        const page = await invoke({ ...summary.diagnosticsRead.input, cursor });
        rows.push(...page.blockedTargets);
        cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(rows, blockedTargets);
    const detail = await invoke(summary.nextRead.input);
    assert.deepEqual(detail.clips.map((row: any) => row.status), ["ready", "blocked"]);
    assert.deepEqual((await invoke(summary.reusedRead.input)).reusedTargets, reusedTargets);
    const first = await invoke(summary.diagnosticsRead.input);
    planHash = "changed";
    await assert.rejects(invoke({ ...summary.diagnosticsRead.input, cursor: first.nextCursor }), /READ_CURSOR_EXPIRED/);
    assert.equal(summarizeBatchPreflight(0, 0).status, "empty");
});

test("a legacy 9-of-38 ready response does not advertise the entire batch", async () => {
    const targets = Array.from({ length: 38 }, (_, i) => ({ nodeId: "n", segmentId: `s${i + 1}` }));
    const handler = pluginMcp.createHandler({
        backend: { previewH3Generation: async () => ({
            ready: true, revision: 1, planHash: "legacy", clips: targets, readyTargets: targets.slice(0, 9),
            blockedTargets: targets.slice(9).map(t => ({ ...t, code: "REFERENCE_INVALID", message: "参考图不可用" })),
        }) },
    } as unknown as Parameters<typeof pluginMcp.createHandler>[0]);
    const summary = await handler.h3_preview_run!({ projectId: "p" }) as any;
    assert.equal(summary.ready, false);
    assert.deepEqual(summary.batch, { status: "partial", readyCount: 9, blockedCount: 29, targetCount: 38 });
});
