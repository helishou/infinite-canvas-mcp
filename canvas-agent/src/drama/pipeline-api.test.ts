import assert from "node:assert/strict";
import test from "node:test";
import { pipelineRoutes, pipelineRoute, pipelineControlRequest, pipelineControlSchema, type PipelineAction } from "./pipeline-api.js";
import { studioToolRequest } from "./studio-tools.js";

test("every shared pipeline write route has a valid MCP projection with the same wire schema", () => {
    const count = "a".repeat(64);
    const cases = [
        { action: "start", episodes: ["ep"], options: { episodeWindow: 4 } },
        { action: "options", options: { concurrency: 4 } },
        { action: "pause" }, { action: "resume", scope: "current" },
        { action: "approve", episodeId: "ep", kind: "content", operationId: "review", expectedFingerprint: count },
        { action: "revoke", episodeId: "ep" }, { action: "release", target: "assets" },
        { action: "retry_failed" }, { action: "retry_job", jobId: "job", retryVersion: count },
        { action: "cancel_job", jobId: "job", stopVersion: count },
        { action: "generate_segments", episodeId: "ep", segmentIds: ["segment"] },
    ] as const;
    assert.deepEqual(cases.map(c => c.action).sort(), Object.keys(pipelineRoutes).sort());
    for (const c of cases) {
        const control = pipelineControlSchema.parse(c);
        const request = pipelineControlRequest("drama/id", control);
        const action = c.action as PipelineAction;
        assert.equal(request.path, pipelineRoute(action, "drama/id"));
        assert.deepEqual(pipelineRoutes[action].schema.parse(request.body), request.body);
        assert.deepEqual(studioToolRequest("drama_pipeline_control", { dramaId: "drama/id", control }), request);
    }
    const whole = pipelineControlRequest("drama", { action: "generate_episode", episodeId: "ep", operationId: "1fcd4576-540b-4f6b-a895-1a2de9848739" });
    assert.equal(whole.path, pipelineRoute("generate_segments", "drama"));
    assert.deepEqual(pipelineRoutes.generate_segments.schema.parse(whole.body), whole.body);
    assert.throws(() => pipelineControlSchema.parse({ action: "approve", episodeId: "ep" }));
    assert.throws(() => pipelineControlSchema.parse({ action: "resume", scope: "typo" }));
    assert.throws(() => pipelineControlSchema.parse({ action: "generate_segments", episodeId: "ep", segmentIds: [] }));
});
