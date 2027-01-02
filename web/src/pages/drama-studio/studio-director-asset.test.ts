import test from "node:test";
import assert from "node:assert/strict";
import type { CastEntry } from "./studio-cast-dedupe";
import { exactDirectorEntry, studioDirectorAsset, studioNavigationParams } from "./studio-director-asset";

const dramaId = "d", episodeId = "ep", assetId = "asset:02", entityId = "actor:02";
const episode = { dramaId, id: episodeId };
const plan = { id: assetId, kind: "character", entity_id: entityId };
const query = new URLSearchParams({ dramaId, episodeId, workspace: "assets", target: "asset:" + assetId, runId: "run" });
const production = (asset_plan: unknown[] = [plan]) =>
    ({ episodeId, draft: { director: { source: { asset_plan } } } });
const actor = { kind: "角色", episodeId, scope: "episode", assetId, entityId, name: "沈青" } as CastEntry;

test("导演只定位当前剧目和分集内有唯一资产计划的实体；保留 ID 内的冒号", () => {
    const focus = studioDirectorAsset(query, dramaId, [episode], production());
    assert.deepEqual(focus, { episodeId, assetId, entityId, kind: "角色" });
    assert.equal(exactDirectorEntry([{ ...actor, episodeId: "other" }, { ...actor, entityId: "other" }, actor], focus!), actor);
    assert.equal(exactDirectorEntry([{ ...actor, assetId: "other" }], focus!), null);
    assert.equal(exactDirectorEntry([actor, { ...actor }], focus!), null);
    for (const plans of [[], [plan, plan], [{ ...plan, asset_id: "other" }], [{ ...plan, kind: "keyframe" }]]) {
        assert.equal(studioDirectorAsset(query, dramaId, [episode], production(plans)), null);
    }
    assert.equal(studioDirectorAsset(query, "other", [episode], production()), null);
    assert.equal(studioDirectorAsset(query, dramaId, [episode, episode], production()), null);
    assert.equal(studioDirectorAsset(query, dramaId, [{ ...episode, dramaId: "other" }], production()), null);
    assert.equal(studioDirectorAsset(query, dramaId, [episode], { ...production(), episodeId: "other" }), null);
});

test("切换剧目、集、工作区不能带出原目标；重复目标和无效工作区不定位", () => {
    for (const [key, value] of query) {
        if (key === "runId") continue;
        for (const mode of ["delete", "append", "set"] as const) {
            const changed = new URLSearchParams(query);
            changed[mode](key, mode === "set" ? "invalid" : value);
            assert.equal(studioDirectorAsset(changed, dramaId, [episode], production()), null, key + ":" + mode);
        }
    }
    const filterQuery = new URLSearchParams(query);
    filterQuery.set("studioFilter", "outdated");
    const next = studioNavigationParams(filterQuery);
    assert.deepEqual(Object.fromEntries(next), { dramaId, episodeId, workspace: "assets" });
    assert.equal(query.get("target"), "asset:" + assetId);
});

test("共享资产只按同一剧目的 sourceProjectId 和 sourceNodeId 打开，不回退到分集同名卡", () => {
    const sharedSource = { dramaId, sourceProjectId: "shared", sourceNodeId: "node" };
    const resolve = (source: unknown) => studioDirectorAsset(query, dramaId, [episode],
        production([{ ...plan, canvas_scope: "shared", sharedSource: source }]), "shared");
    for (const bad of [null, { ...sharedSource, dramaId: "other" }, { ...sharedSource, sourceProjectId: "other" }, { ...sharedSource, sourceNodeId: "" }]) {
        assert.equal(resolve(bad), null);
    }
    const shared = { ...actor, scope: "shared" as const, assetId: "canonical", canvasId: "shared", nodeId: "node" };
    const focus = resolve(sharedSource)!;
    assert.equal(exactDirectorEntry([actor, shared], focus), shared);
    assert.equal(exactDirectorEntry([actor, { ...shared, canvasId: "other" }, { ...shared, nodeId: "other" }], focus), null);
});
