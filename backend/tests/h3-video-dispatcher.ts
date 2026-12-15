import assert from "node:assert/strict";
import type { CanvasVideoDispatcher, CanvasVideoGenerationInput } from "../src/canvas/video-dispatcher.js";
import { H3ClipInputs } from "../src/canvas/h3-clip-inputs.js";
import { h3ConfirmationPhaseParams, stableH3Fingerprint } from "../src/canvas/h3-cache.js";
import { confirmationOf, extractParams, recordOf, withPlannedSeed, type H3RunInput } from "../src/canvas/h3-run-input.js";
import type { RuntimeTask } from "../src/db.js";
import type { Stores } from "../src/stores/types.js";

// A named model with the legacy flags lets the planner exercise recovery of
// saved runs without enabling a native provider or altering ordinary defaults.
export const legacyProfile = { selectedVideoModelEnabled: false, selectedVideoModel: "fixture::legacy" };

// The retired native executor used a different child record than selected video
// workflows. Model its receipt from the persisted plan and decision, not live
// Clip settings. These tests exercise the runner and its recovery of those
// records; h3-execution-contract covers the current wire payload separately.
function archivedChild(stores: Stores, request: CanvasVideoGenerationInput) {
    const parent = stores.tasks.get(String(request.params?.parentTaskId));
    assert.ok(parent);
    const input = parent.input as H3RunInput;
    const binding = recordOf(request.params?.canvasBinding);
    const plan = input.runPlan?.plans.find(p => p.nodeId === binding.nodeId && p.segmentId === binding.segmentId);
    assert.ok(plan);
    const clips = new H3ClipInputs(stores);
    const { segment, metadata, defaults } = clips.read(input, plan);
    const { pending, inFlight } = confirmationOf(parent);
    const decision = inFlight?.childTaskId === request.clientTaskId ? inFlight : undefined;
    const override = decision?.postpassParams ?? withPlannedSeed(input, plan, clips.continuationOverride(input, plan, input.params || {}));
    const phase = h3ConfirmationPhaseParams(segment, extractParams(segment, override, metadata, defaults), Boolean(decision));
    const first = pending.find(item => item.nodeId === plan.nodeId && item.segmentId === plan.segmentId);
    const params = { ...phase, ...request.params };
    if (phase.latentConfirmationPhase) {
        params.latentCheckpointId = first ? stores.tasks.get(first.firstPassChildTaskId)?.params.latentCheckpointId
            : stableH3Fingerprint([parent.id, plan.nodeId, plan.segmentId, request.clientTaskId]);
    }
    if (plan.continuation) params.continuationTask = JSON.stringify({ ...plan.continuation, run: parent.id });
    return {
        input: { prompt: request.prompt, ...(phase.postGenerationOnly && first ? { video: first.firstPassResult } : {}) },
        params,
    };
}

export function videoDispatcher(stores: Stores, provider: {
    run: (preset: string, input: Record<string, unknown>, params: Record<string, unknown>, url?: string, id?: string, bind?: (task: RuntimeTask) => void) => Promise<RuntimeTask>;
    cancel?: (id: string) => unknown;
}) {
    return {
        generationSettings: () => ({}),
        start(request: CanvasVideoGenerationInput, bind?: (task: RuntimeTask) => void) {
            const id = request.clientTaskId!;
            assert.ok(id);
            const receipt = archivedChild(stores, request);
            const submission = provider.run(request.model, receipt.input, receipt.params, undefined, id, bind);
            void submission.catch(error => stores.tasks.update(id, { status: "failed", error: String(error) }));
            return { taskId: id };
        },
        cancel(id: string) { provider.cancel?.(id); },
    } as unknown as CanvasVideoDispatcher;
}
