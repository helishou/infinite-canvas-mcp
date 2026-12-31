import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { migrateSeriesLocation } from "./workbench-entry";

test("retired Studio bookmarks keep the owner, authoring workspace and unrelated URL fields", () => {
    for (const [tab, dest] of [["assets", "assets"], ["topic", "settings"], ["outline", "settings"], ["source", "story"], ["script", "story"]]) {
        const source = new URLSearchParams({ dramaId: "d", episodeId: "e", workspace: "series", seriesView: "planning", seriesTab: tab, keep: "ok" });
        const next = migrateSeriesLocation(source)!;
        assert.equal(next.get("studioTab") ?? next.get("workspace"), dest);
        assert.equal(next.get("keep"), "ok");
        assert.equal(next.get("dramaId"), "d"); assert.equal(next.get("episodeId"), "e");
        assert.equal(next.has("seriesView"), false); assert.equal(next.has("seriesTab"), false);
        assert.equal(migrateSeriesLocation(next), null);
    }
    assert.equal(migrateSeriesLocation(new URLSearchParams("workspace=shots")), null);
});

test("Studio uses its episode rail and the canvas switcher preserves the open overlay", () => {
    const source = readFileSync(new URL("../drama-studio/index.tsx", import.meta.url), "utf8");
    assert.doesNotMatch(source, /ProductionWorkspaceMenus/);
    assert.match(source, /data-studio-status-cell-no=\{ep\.no\}[\s\S]{0,400}onClick=\{\(\) => selectEpisode\(ep\)\}/);
    assert.match(source, /<WorkspaceViewSwitcher[\s\S]{0,500}if \(next === "canvas"\) openInCanvas\(\); else if \(source\.kind === "folder"\) setFolderCanvasCloseRequest\(n => n \+ 1\); else canvasHost\?\.collapse\?\.\(\)/);
    assert.match(source, /<FolderCanvasView[^>]+closeRequest=\{folderCanvasCloseRequest\} onClose=\{\(\) => setFolderCanvas\(null\)\}/);
    assert.match(source, /inert=\{Boolean\(source\.kind === "folder" && folderCanvas\)\}/);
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
