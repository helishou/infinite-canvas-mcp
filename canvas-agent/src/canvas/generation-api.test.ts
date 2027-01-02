import assert from "node:assert/strict";
import test from "node:test";
import { canvasGenerationBatchSchema, h3ConfirmationSchema, h3StopBindingSchema } from "./generation-contract.js";
import { canvasTaskListPath, canvasTaskReceiptPath, canvasTaskStatusPath, canvasTaskActionPath } from "./generation-api.js";

test("generation scope, confirmation and cancellation share one browser-safe wire contract", () => {
    const target = { nodeId: "n", segmentId: "s" };
    const command = { mode: "video", operation: "h3-run", projectId: "p", idempotencyKey: "key", params: { seed: 123, steps: 8, width: 1920, height: 1088 } };
    assert.deepEqual(canvasGenerationBatchSchema.parse({ command, targets: [target] }).command, command);
    assert.equal(canvasGenerationBatchSchema.safeParse({ command, targets: [target, target] }).success, false);
    assert.equal(h3ConfirmationSchema.safeParse({ action: "confirm", segmentId: "s", expectedRevision: 0 }).success, true);
    assert.equal(h3ConfirmationSchema.safeParse({ action: "confirm", segmentId: "s", expectedRevision: -1 }).success, false);
    assert.equal(h3StopBindingSchema.safeParse({ projectId: "p", ...target, childTaskId: "" }).success, true);
    assert.equal(canvasTaskListPath({ taskIds: ["a", "b"], summary: true }), "/tasks?taskIds=a%2Cb&summary=true");
    assert.equal(canvasTaskReceiptPath("a/b"), "/tasks/a%2Fb?view=receipt");
    assert.equal(canvasTaskStatusPath("a/b"), "/tasks/a%2Fb/status");
    assert.equal(canvasTaskActionPath("a/b", "cancel"), "/tasks/a%2Fb/cancel");
});
