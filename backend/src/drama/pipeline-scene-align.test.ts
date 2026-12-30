/**
 * 拆镜回写前的环境/场次对齐：生成时用具体场景实体，回写 op 只认剧本场次 occurrence。
 * 这里覆盖实体 id 无法映射成 sceneId 导致 SCENE_STORYBOARD_SCENE_NOT_FOUND 的真实形状。
 */
import assert from "node:assert/strict";
type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}
import { alignPlannedShotScenes, buildSceneSeedsFromStoryboard } from "./pipeline.js";

const scenes = [
    { id: "script-74105f080811", environmentId: "第一章 二害与初遇", title: "第一章 二害与初遇" },
];
const environments = [
    { id: "entity-scene-vv474z", name: "南漳七绝山官道" },
    { id: "entity-scene-14t1stg", name: "荒野古道" },
];

test("实体环境映射到唯一剧本场次，实体 id 留在 sceneEnvironmentId 供图片绑定", () => {
    const shots = [
        { id: "SH1", scene_id: "entity-scene-vv474z" },
        { id: "SH2", scene_id: "entity-scene-14t1stg", sceneEnvironmentId: "entity-scene-14t1stg" },
    ];
    const aligned = alignPlannedShotScenes(shots, scenes, environments);
    assert.deepEqual(aligned.map(shot => shot.scene_id), ["第一章 二害与初遇", "第一章 二害与初遇"]);
    assert.deepEqual(aligned.map(shot => shot.sceneEnvironmentId), ["entity-scene-vv474z", "entity-scene-14t1stg"]);
    assert.deepEqual(aligned.map(shot => shot.id), ["SH1", "SH2"], "不改镜头身份与顺序");
    assert.notEqual(aligned[0], shots[0], "返回新对象，不就地改 planner 产物");
});

test("已是剧本场次环境的镜头保持原样，不覆盖显式 sceneEnvironmentId", () => {
    const shot = { id: "SH1", scene_id: "第一章 二害与初遇", sceneEnvironmentId: "entity-scene-vv474z" };
    const [aligned] = alignPlannedShotScenes([shot], scenes, environments);
    assert.equal(aligned, shot);
});

test("分镜阶段设计的场景登记为 scene_registry 与 asset_plan，场景设定取首镜画面设计", () => {
    const hash = (value: string) => `h${value.length}`;
    const designed = "暖金余光从左上斜落，雕花拔步床的床柱与暗金帐幔占据左侧，海窟水光在帐面投出冷蓝波纹。";
    const seeds = buildSceneSeedsFromStoryboard([
        { sceneName: "沉金海窟拔步床", environmentId: "env-沉金海窟拔步床",
            beats: [{ imagePrompt: designed, visual: "陆沉系带" }, { imagePrompt: "后续只写增量" }] },
        { sceneName: "焚天凤阙", environmentId: "env-焚天凤阙", beats: [{ visual: "凤凌霄抬眼" }] },
    ], {
        script_scenes: [{ id: "script-99cbf727a622", scene_name: "第三章" }],
        scene_registry: [],
        asset_plan: [{ id: "asset-character-luchen", kind: "character", asset_name: "陆沉" }],
    }, hash);
    assert.equal(seeds.length, 2, "剧本场次标题不产生场景，分镜设计的每个场景各登记一次");
    assert.equal(seeds[0].registry.id, "env-沉金海窟拔步床", "分镜 environmentId 直接成为 scene_registry.id");
    assert.equal(seeds[0].registry.name, "沉金海窟拔步床");
    assert.equal(seeds[0].registry.description, designed, "场景设定来自分镜首镜 imagePrompt，不是空置占位");
    assert.equal(seeds[0].plan.kind, "scene");
    assert.equal(seeds[0].plan.entity_id, seeds[0].registry.id);
    assert.ok(seeds[0].plan.id.startsWith("asset-scene-"));
    assert.equal(seeds[1].registry.id, "env-焚天凤阙");
    assert.ok(!String(seeds[1].registry.description || "").includes("空置场景"));
    // 已登记同名/同 ID 场景时不再重复补建，保护用户已有场景卡与参考图。
    assert.equal(buildSceneSeedsFromStoryboard([
        { sceneName: "沉金海窟拔步床", environmentId: "env-沉金海窟拔步床", beats: [] },
    ], { scene_registry: [seeds[0].registry], asset_plan: [seeds[0].plan] }, hash).length, 0);
});

test("sceneName 缺失或为内部 ID 时不把稳定标识写进 scene_registry.name", () => {
    const hash = (value: string) => `h${value.length}`;
    const seeds = buildSceneSeedsFromStoryboard([
        { sceneName: "", environmentId: "entity-scene-1m67vw3", beats: [{ imagePrompt: "冷青晨光" }] },
        { sceneName: "env-1gmjbod", environmentId: "env-1gmjbod", beats: [] },
        { sceneName: "沉金海窟长阶", environmentId: "env-1cvv54p", beats: [] },
    ], { script_scenes: [{ id: "occ-1", scene_id: "env-1gmjbod", scene_name: "长阶尽头" }], scene_registry: [], asset_plan: [] }, hash);
    assert.equal(seeds.length, 2);
    assert.deepEqual(seeds.map(seed => seed.registry.name), ["长阶尽头", "沉金海窟长阶"]);
    assert.deepEqual(seeds.map(seed => seed.registry.id), ["env-1gmjbod", "env-1cvv54p"]);
});

test("多个剧本场次且无匹配时保持原值，交给后端校验明确拒绝而不瞎猜", () => {
    const many = [...scenes, { id: "script-2", environmentId: "第二章", title: "第二章" }];
    const shot = { id: "SH1", scene_id: "entity-scene-vv474z" };
    const [aligned] = alignPlannedShotScenes([shot], many, environments);
    assert.equal(aligned, shot);
});


test("missing scene display name never leaks stable IDs into registered model prose", () => {
    const seeds = buildSceneSeedsFromStoryboard([
        {sceneName: "env-1cvv54p", environmentId: "env-1cvv54p"},
        {environmentId: "entity-scene-1m67vw3"},
    ], {scene_registry: [], asset_plan: []}, value => String(value.length) + value.slice(-1));
    assert.deepEqual(seeds, [], "no authoritative name: do not fabricate a location");
});
