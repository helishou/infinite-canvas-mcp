import assert from "node:assert/strict";
import test from "node:test";
import { productionEditSchema } from "./production-contract.js";

test("property: direct Clip writes accept exactly one complete address, authorization and nonblank text", () => {
    const combinations: string[] = [];
    let checked = 0;
    // 3 address bits × authorization bit × blank/nonblank bit. No projection or fixtures needed.
    for (let bits = 0; bits < 32; bits++) {
        const operation = {
            type: "set_director_clip_prompt",
            ...(bits & 1 ? { shotId: "shot-A" } : {}),
            ...(bits & 2 ? { nodeId: "node-B" } : {}),
            ...(bits & 4 ? { segmentId: "clip-B" } : {}),
            confirmed: Boolean(bits & 8),
            prompt: bits & 16 ? "  Keep exact whitespace.\n" : "   ",
        };
        const result = productionEditSchema.safeParse({ operationId: "write", ops: [operation] });
        const address = bits & 7;
        const allowed = (address === 1 || address === 6) && (bits & 24) === 24;
        if (result.success !== allowed) combinations.push(JSON.stringify({ operation, allowed, accepted: result.success }));
        if (result.success && allowed) assert.deepEqual(result.data.ops[0], operation);
        checked++;
    }
    assert.equal(checked, 32);
    assert.deepEqual(combinations, []);
});
