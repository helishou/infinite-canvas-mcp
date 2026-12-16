import assert from "node:assert/strict";
import test from "node:test";

import { occupiedContinuityFrame } from "./continuity-merge.js";

test("event uniqueness is per timeline, fact, shot and frame, independent of generated IDs or change order", () => {
    const anchor = { timeline_id: "T", fact_id: "F", shot_id: "S", local_frame: 0 };
    const add = (id: string, position: Partial<typeof anchor>) => ({
        collection: "events" as const, action: "upsert" as const, id,
        value: { ...anchor, ...position, id },
    });
    for (let frame = 0; frame < 96; frame++) {
        const left = add("left", { local_frame: frame });
        const right = add("right", { local_frame: frame });
        assert.equal(occupiedContinuityFrame([left, right], []), true);
        assert.equal(occupiedContinuityFrame([right], [left.value]), true);
        for (const offset of [{ timeline_id: "T2" }, { fact_id: "F2" }, { shot_id: "S2" }, { local_frame: (frame + 1) % 96 }]) {
            const distinct = add("right", { local_frame: frame, ...offset });
            assert.equal(occupiedContinuityFrame([distinct], [left.value]), false);
        }
        const drop = { collection: "events" as const, action: "delete" as const, id: left.id };
        assert.equal(occupiedContinuityFrame([right, drop], [left.value]), false);
        assert.equal(occupiedContinuityFrame([drop, right], [left.value]), false);
    }
});
