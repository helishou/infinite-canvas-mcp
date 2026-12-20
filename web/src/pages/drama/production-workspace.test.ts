import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { productionWorkspaceQuery } from "./production-workspace";

test("workspace navigation preserves ownership and unrelated query fields while replacing previous object focus", () => {
    const search = new URLSearchParams("dramaId=drama&episodeId=ep&productionKind=episode&productionId=ep&from=dramas&workspace=shots&target=shot:old&nodeId=old&segmentId=old&runId=run&workId=work&custom=keep");
    const next = productionWorkspaceQuery(search, "assets", { target: { kind: "asset", id: "asset:1" } });
    for (const key of ["dramaId", "episodeId", "productionKind", "productionId", "from", "custom"]) assert.equal(next.get(key), search.get(key));
    assert.equal(next.get("target"), "asset:asset:1");
    for (const key of ["nodeId", "segmentId", "runId", "workId"]) assert.equal(next.has(key), false);
    assert.equal(search.get("target"), "shot:old");
});

test("embedded workspace navigation retains running work identity and legacy keyframe links", () => {
    const next = productionWorkspaceQuery(new URLSearchParams("workId=work&runId=run&productionKind=canvas&productionId=shared"), "shots", { embedded: true, target: { kind: "keyframe", id: "shot-1" } });
    assert.equal(next.get("workId"), "work");
    assert.equal(next.get("runId"), "run");
    assert.equal(next.get("productionId"), "shared");
    assert.equal(next.get("target"), "frame:shot-1");
});

test("series planning links retain workspace=series and clear seriesView when leaving that scope", () => {
    const next = productionWorkspaceQuery(new URLSearchParams("dramaId=d&episodeId=e"), "series", { seriesView: "planning" });
    assert.equal(next.get("workspace"), "series");
    assert.equal(next.get("seriesView"), "planning");
    assert.equal(productionWorkspaceQuery(next, "overview").has("seriesView"), false);
});

test("Studio uses its episode rail and the canvas switcher preserves the open overlay", () => {
    const source = readFileSync(new URL("../drama-studio/index.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(source, /ProductionWorkspaceMenus/);
    assert.match(source, /data-studio-status-cell-no=\{ep\.no\}[\s\S]{0,400}onClick=\{\(\) => selectEpisode\(ep\)\}/);
    assert.match(source, /<WorkspaceViewSwitcher[\s\S]{0,300}if \(next === "canvas"\) openInCanvas\(\); else canvasHost\?\.collapse\?\.\(\)/);
    const canvasToolbar = readFileSync(new URL("../../components/production/canvas-production-workspace.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(canvasToolbar, /key: "history", label: t\("productionCanvas\.advanced"\)/);
    assert.match(canvasToolbar, /overlayHost\.switchProductionCanvas\(\{ projectId: canvasId, dramaId: context\.dramaId!, episodeId: id, keepCanvasOpen: true \}\)/);
    const canvasHost = readFileSync(new URL("../../lib/canvas/canvas-host.tsx", import.meta.url), "utf8");
    assert.match(canvasHost, /switchProductionCanvas: \(target: ProductionCanvasTarget\) => void/);
    const overlay = readFileSync(new URL("./workbench-canvas.tsx", import.meta.url), "utf8");
    assert.match(overlay, /visible: destination\.keepCanvasOpen/);
    // 分集切换必须就地更新画布目标；drama-studio 的 storageKey 固定，不能只在键恰好匹配时才 setTarget。
    assert.doesNotMatch(overlay, /if \(storageKey === nextStorageKey\)/);
    assert.match(overlay, /setTarget\(\{ projectId: destination\.projectId \}\);[\s\S]{0,120}setRequestId/);
});
