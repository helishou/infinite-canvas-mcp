/** 阶段注册表一致性：每个 kind 只有一行声明，池/成本/前置/文案均齐备，避免新增阶段漏改多张表。 */
import assert from "node:assert/strict";
import { PIPELINE_STAGE_SPECS } from "./pipeline.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

test("阶段注册表：kind/stage 唯一，必填字段齐全", () => {
    const kinds = PIPELINE_STAGE_SPECS.map(spec => spec.kind);
    const stages = PIPELINE_STAGE_SPECS.map(spec => spec.stage);
    assert.equal(new Set(kinds).size, kinds.length, "kind 不能重复");
    assert.equal(new Set(stages).size, stages.length, "stage 不能重复");
    for (const spec of PIPELINE_STAGE_SPECS) {
        assert.ok(spec.label && spec.shortLabel, `${spec.kind} 缺中文名`);
        assert.ok(spec.stallMs > 0, `${spec.kind} 缺卡死阈值`);
        assert.ok(Array.isArray(spec.requires), `${spec.kind} 缺前置声明`);
        assert.ok(["text", "image", "video", "render", ""].includes(spec.pool), `${spec.kind} 池非法`);
        assert.ok(["drama", "episode", "segment", "display"].includes(spec.scope), `${spec.kind} scope 非法`);
    }
});

test("阶段注册表：集级前置严格保序，剧目级 bible→plan，video 才计费", () => {
    const byKind = new Map(PIPELINE_STAGE_SPECS.map(spec => [spec.kind, spec]));
    assert.deepEqual(byKind.get("plan")?.requires, ["bible"]);
    assert.deepEqual(byKind.get("assets")?.requires, ["script"]);
    assert.deepEqual(byKind.get("render")?.requires, ["video"]);
    assert.equal(byKind.get("render")?.cost, null, "render 是合成，不单独计费");
    assert.equal(byKind.get("cast_image")?.pool, "", "逐图展示行不进派发池");
    assert.equal(byKind.get("segment_prompt")?.scope, "segment");
});
