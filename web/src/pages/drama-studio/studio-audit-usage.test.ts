import test from "node:test";
import assert from "node:assert/strict";
import { buildAuditUsage, type AuditUsage } from "./studio-audit-usage";

const source = {
    asset_plan: [
        { id: "AST-CHAR-A", kind: "character", asset_name: "甲" },
        { id: "AST-SCENE-B", kind: "scene", asset_name: "乙景" },
        { id: "AST-PROP-MISSING", kind: "prop", asset_name: "丙道具" },
        { id: "KF-1", kind: "keyframe", name: "附加帧" },
    ],
    subject_registry: [
        { id: "SUB-A", pictureBindings: [{ assetId: "AST-CHAR-A" }] },
        { id: "SUB-B", pictureBindings: [{ assetId: "AST-SCENE-B" }] },
        { id: "SUB-MISS", pictureBindings: [{ assetId: "AST-PROP-MISSING" }] },
        { id: "SUB-KF", pictureBindings: [{ assetId: "KF-1" }] },
    ],
    shots: [
        { id: "S1", visual: "甲在乙景", duration_frames: 48, subject_usages: [{ subjectId: "SUB-A" }, { subjectId: "SUB-B" }] },
        { id: "S2", visual: "丙道具特写", duration_frames: 24, subject_usages: [{ subjectId: "SUB-MISS" }] },
        { id: "S3", visual: "未关联的附加帧", duration_frames: 24, subject_usages: [{ subjectId: "SUB-KF" }] },
    ],
    segments: [
        { id: "SEG1", summary: "第一段", shot_ids: ["S1", "S2", "NOT-EXIST"] },
    ],
};
const assets: Record<string, unknown> = {
    "AST-CHAR-A": { storageKey: "image:aaa" },
    "AST-SCENE-B": {}, // 真值里没有 storageKey：必须判缺少参考图、不渲染图
    "KF-1": { storageKey: "image:kf1" },
};
const artifacts = [{
    kind: "h3", targetId: "SEG1", references: [
        { label: "<Picture 1>", assetId: "AST-CHAR-A", storageKey: "image:aaa", sent: true },
        { label: "<Picture 2>", assetId: "AST-SCENE-B", sent: false },
        { label: "<Picture 3>", assetId: "AST-PROP-MISSING", storageKey: "image:prop" },
    ],
}];

test("buildAuditUsage：issue 由真值派生，storageKey 决定缩略图", () => {
    const usage: AuditUsage = buildAuditUsage(source, assets, artifacts);
    assert.equal(usage.segments.length, 1);
    const seg = usage.segments[0];
    assert.equal(seg.id, "SEG1");
    assert.equal(seg.title, "第一段");
    assert.equal(seg.shotCount, 2); // 不存在的镜头 id 不能混进真实镜头
    const byId = new Map(seg.assets.map((a) => [a.assetId, a]));
    assert.equal(byId.get("AST-CHAR-A")?.storageKey, "image:aaa");
    assert.equal(byId.get("AST-CHAR-A")?.issue, undefined, "随本次请求发送不算待核查");
    assert.equal(byId.get("AST-CHAR-A")?.status, "随当前请求发送");
    assert.equal(byId.get("AST-SCENE-B")?.issue, "missing-image", "没有 storageKey 优先于 not-sent");
    assert.equal(byId.get("AST-SCENE-B")?.storageKey, "", "无 storageKey 不渲染缩略图");
    assert.equal(byId.get("AST-PROP-MISSING")?.issue, undefined, "有图且已附图");
    assert.equal(byId.get("AST-PROP-MISSING")?.storageKey, "image:prop", "请求记录里的真 storageKey 可作缩略图来源");
    assert.equal(seg.pendingCount, 1);
    assert.deepEqual(usage.warnings, ["第 1 段有无法读取的镜头，请打开该段核查"]);
});

test("buildAuditUsage：not-sent / not-selected 与未关联镜头来自真实引用与段归属", () => {
    const usage = buildAuditUsage(source, { ...assets, "AST-PROP-MISSING": { storageKey: "image:prop" } }, [
        { kind: "h3", targetId: "SEG1", references: [{ assetId: "AST-CHAR-A", storageKey: "image:aaa", sent: false }] },
    ]);
    const byId = new Map(usage.segments[0].assets.map((a) => [a.assetId, a]));
    assert.equal(byId.get("AST-CHAR-A")?.issue, "not-sent", "显式 sent=false 才是本次请求不附图");
    assert.equal(byId.get("AST-PROP-MISSING")?.issue, "not-selected", "有图但本次请求没引用");
    assert.equal(usage.unassignedShots.length, 1);
    assert.equal(usage.unassignedShots[0].id, "S3");
    assert.equal(usage.unassignedShots[0].position, 2);
    assert.equal(usage.unassignedShots[0].chips[0]?.name, "附加帧", "未关联镜头保留其真实资产 chip");
    assert.equal(usage.unassignedShots[0].chips[0]?.kind, "image", "keyframe 归附加素材");
    assert.equal(usage.counts.image, 1);
});

test("影策口径：资产卡显示本段请求携带的造型图，而不是资产主图", () => {
    const usage = buildAuditUsage({
        asset_plan: [{ id: "AST-CHAR", kind: "character", asset_name: "崇良" }],
        shots: [{ id: "S1", visual: "崇良出现", duration_frames: 48 }],
        segments: [{ id: "SEG1", shot_ids: ["S1"] }],
    }, { "AST-CHAR": { storageKey: "image:main" } }, [
        { kind: "h3", targetId: "SEG1", references: [{ assetId: "AST-CHAR", storageKey: "image:look-2", sent: true }] },
    ]);
    assert.equal(usage.segments[0].assets[0].storageKey, "image:look-2");
});

test("影策口径：段时长用整数秒、段标题取场景环境名、资产按 shot 实体 id 解析", () => {
    const usage = buildAuditUsage({
        scene_registry: [{ id: "ENV_1", name: "七绝山道" }],
        character_registry: [{ id: "CHAR_1", name: "崇良" }],
        asset_plan: [
            { id: "AST_CHAR", entity_id: "CHAR_1", kind: "character", asset_name: "崇良" },
            { id: "AST_SCENE", entity_id: "ENV_1", kind: "scene", asset_name: "七绝山道" },
            { id: "AST_PROP", kind: "prop", asset_name: "铁鞭" },
        ],
        shots: [{ id: "S1", scene_id: "ENV_1", characters: ["CHAR_1"], prop_ids: ["AST_PROP"], visual: "无资产名", duration_frames: 240 }],
        segments: [{ id: "SEG1", summary: "剧本场次级标题", title: "镜头小标题", shot_ids: ["S1"] }],
    }, { AST_CHAR: { storageKey: "image:c" }, AST_SCENE: { storageKey: "image:s" }, AST_PROP: { storageKey: "image:p" } }, []);
    assert.equal(usage.segments[0].title, "七绝山道", "段标题取场景环境名，不用剧本场次/镜头标题");
    assert.equal(usage.segments[0].durationLabel, "10秒", "影策时长是整数秒 + 秒");
    assert.deepEqual(usage.segments[0].assets.map(a => a.assetId).sort(), ["AST_CHAR", "AST_PROP", "AST_SCENE"]);
    assert.deepEqual(usage.counts, { character: 1, scene: 1, prop: 1, image: 0 });
});

test("buildAuditUsage：已登记但镜头未引用的环境仍出现在分集核查里", () => {
    const usage = buildAuditUsage({
        asset_plan: [{ id: "AST-SCENE", entity_id: "entity-scene-1", kind: "scene", asset_name: "官道" }],
        shots: [{ id: "S1", scene_id: "第一章占位", visual: "山道上行走", duration_frames: 48 }],
        segments: [{ id: "SEG1", shot_ids: ["S1"] }],
    }, { "AST-SCENE": { storageKey: "image:scene" } }, []);
    assert.equal(usage.counts.scene, 1, "环境资产不能因为拆分没绑定就显示为 0");
    assert.equal(usage.unassignedAssets.length, 1);
    assert.equal(usage.unassignedAssets[0].assetId, "AST-SCENE");
    assert.equal(usage.unassignedAssets[0].kind, "scene");
    assert.equal(usage.unassignedAssets[0].status, "未选为本段参考");
    assert.equal(usage.assetCount, 1);
});

test("buildAuditUsage：镜头绑定场景实体时按 entity_id 命中环境资产，占位场景名不误命中", () => {
    const usage = buildAuditUsage({
        asset_plan: [{ id: "AST-SCENE", entity_id: "entity-scene-1", kind: "scene", asset_name: "官道" }],
        shots: [{ id: "S1", sceneEnvironmentId: "entity-scene-1", scene_id: "第一章占位", visual: "山道", duration_frames: 48 }],
        segments: [{ id: "SEG1", shot_ids: ["S1"] }],
    }, { "AST-SCENE": { storageKey: "image:scene" } }, []);
    assert.equal(usage.segments[0].assets[0].assetId, "AST-SCENE");
    assert.equal(usage.unassignedAssets.length, 0);
});

test("buildAuditUsage：keyframe 归附加素材，无 source 时全部为空且无告警", () => {
    const usage = buildAuditUsage({ ...source, subject_registry: [{ id: "SUB-KF", pictureBindings: [{ assetId: "KF-1" }] }] }, assets, []);
    assert.equal(usage.segments[0].assets.some((a) => a.kind === "image"), false);
    const empty = buildAuditUsage(null, {}, []);
    assert.equal(empty.segments.length, 0);
    assert.equal(empty.unassignedShots.length, 0);
    assert.deepEqual(empty.warnings, []);
    assert.equal(empty.assetCount, 0);
});
