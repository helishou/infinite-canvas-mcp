import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BASE_H3_NODE_METADATA } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { referencePromptEditPatch, REFERENCE_PROMPT_IDENTITY_ISSUE } from "@basketikun/canvas-agent/reference-contract";
import { captureCanvasInputs } from "./canvas-inputs.js";

const makeProject = (prompt: string) => ({
    id: "CANVAS",
    revision: 1,
    nodes: [{ id: "H3", type: "minimax-h3:video", metadata: { ...BASE_H3_NODE_METADATA, segments: [{ id: "PHYSICAL_CLIP", taskMode: "t2v", duration: 4, megapixels: 0.4, prompt }] } }],
    connections: [],
});

const production = {
    director: {
        assets: {}, shotInputs: {},
        source: {
            fps_num: 24, fps_den: 1,
            script_scenes: [{ id: "SCENE", scene_id: "ROOM", scene_name: "厨房", text: "", beat_ids: ["BEAT"] }],
            shots: [{ id: "SHOT", scene_id: "ROOM", story_beat_ids: ["BEAT"] }],
            segments: [{ id: "CLIP", shot_ids: ["SHOT"] }],
        },
    },
    clipGroups: [{ id: "CLIP", nodeId: "H3", segmentId: "PHYSICAL_CLIP", shotIds: ["SHOT"] }],
    settings: {},
} as any;

test("canvas generation blocks an empty H3 format scaffold but accepts a substantive saved prompt", () => {
    const emptyScaffold = "integrated_multimodal_description:\n\noverall_soundscape:\n\nnon_diegetic_music:";
    const capture = (prompt: string) => captureCanvasInputs(makeProject(prompt) as any, production, ["segment:CLIP"], {}, () => null);

    const blocked = capture(emptyScaffold);
    assert.equal(blocked.blockedTargets[0]?.targetId, "segment:CLIP");
    assert.match(blocked.blockedTargets[0]?.message || "", /提示词为空/);

    const ready = capture("integrated_multimodal_description:\n固定镜头中，一名成年女性走进厨房，雨声渐弱。\n\noverall_soundscape:\n雨声与脚步声。\n\nnon_diegetic_music:\nN/A");
    assert.equal(ready.targets.length, 1);
    assert.equal(ready.blockedTargets.length, 0);
});

const compiled = (() => {
    const prompt = "integrated_multimodal_description:\n[Shot 1] 固定镜头中，一名成年女性走进厨房。\n\noverall_soundscape:\n雨声。\n\nnon_diegetic_music:\nN/A";
    const sha256 = createHash("sha256").update(prompt).digest("hex");
    const engine = { commit: "a".repeat(40), patchVersion: "test", runtimeId: "runtime", version: "4.3.9", compilerHashes: { h3: "h3", image: "image" } };
    return { prompt, sha256, engine };
})();
const formalProject = (projection: Record<string, unknown>) => {
    const project = makeProject(compiled.prompt);
    (project.nodes[0].metadata.segments[0] as any).productionClipProjection = projection;
    return project;
};
const formalProduction = () => ({
    ...production,
    director: {
        ...production.director,
        engine: compiled.engine,
        sourceHash: "source",
        artifacts: [{ id: "ARTIFACT", targetId: "CLIP", kind: "h3", prompt: compiled.prompt, sha256: compiled.sha256, sourceHash: "source",
            status: "ready", references: [], receipt: { sourceHash: "source", promptHash: compiled.sha256, engineRuntimeId: "runtime", engine: compiled.engine } }],
    },
});

test("a formal Clip that applied the current artifact is executable", () => {
    const capture = captureCanvasInputs(formalProject({ artifactId: "ARTIFACT", promptHash: compiled.sha256 }) as any, formalProduction() as any, ["segment:CLIP"], {}, () => null);
    assert.equal(capture.blockedTargets.length, 0, JSON.stringify(capture.blockedTargets));
    assert.equal(capture.targets.length, 1);
});

test("a formal Clip can generate its live prompt while its applied artifact is stale", () => {
    const capture = captureCanvasInputs(formalProject({ artifactId: "OLD-ARTIFACT", promptHash: "old" }) as any, formalProduction() as any, ["segment:CLIP"], {}, () => null);
    assert.equal(capture.blockedTargets.length, 0, JSON.stringify(capture.blockedTargets));
    assert.equal(capture.targets.length, 1);
});

test("batch preflight counts distinct submitted scenes but pins every archived alias", t => {
    const dir = mkdtempSync(join(tmpdir(), "canvas-scene-preflight-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, "source.png"), copy = join(dir, "copy.png");
    writeFileSync(source, "scene");
    writeFileSync(copy, "scene");
    const digest = (str: string) => createHash("sha256").update(str).digest("hex");
    const ref = (id: string, storageKey: string, role: string) =>
        ({ id, assetId: id, label: id, storageKey, role, mediaType: "image", usage: "reference", enabled: true });
    const refs = [ref("scene", "image:scene", "scene"), ref("copy", "image:copy", "scene"),
        ...Array.from({ length: 8 }, (_, i) => ref(`prop-${i}`, `image:prop-${i}`, "prop"))];
    const project = makeProject("场景 <Picture 1> <Picture 2>；道具 <Picture 10>。");
    Object.assign(project.nodes[0].metadata.segments[0], { taskMode: "ref2va", referenceBindings: refs });
    const original = structuredClone(project);
    const capture = (options: { distinct?: boolean; unindexed?: boolean } = {}) => {
        const lookups = new Map<string, number>();
        const result = captureCanvasInputs(project as any, production, ["segment:CLIP"], {}, key => {
            lookups.set(key, (lookups.get(key) ?? 0) + 1);
            return { filePath: key === "image:copy" ? copy : source, sha256: options.unindexed
                ? undefined : digest(key === "image:copy" && options.distinct ? "different" : key.startsWith("image:prop") ? key : "scene") };
        });
        assert.ok([...lookups.values()].every(count => count === 1), "validation and snapshot reuse archive metadata");
        return result;
    };
    const ready = capture();
    assert.equal(ready.targets.length, 1, JSON.stringify(ready.blockedTargets));
    assert.equal((ready.project as any).canvasReferenceDigests["image:scene"], digest("scene"));
    assert.equal((ready.project as any).canvasReferenceDigests["image:copy"], digest("scene"));
    assert.deepEqual(project, original, "preflight never rewrites authoring or archived keys");
    for (const options of [{ distinct: true }, { unindexed: true }]) {
        assert.match(capture(options).blockedTargets[0]?.message || "", /最多支持 9 张/);
    }
    // A digest can coalesce two slots, but must not hide a missing archive behind its twin.
    rmSync(copy);
    assert.match(capture().blockedTargets[0]?.message || "", /参考文件不存在：image:copy/);
});

test("preflight counts a storyboard sheet as one slot and checks its individual panels", t => {
    const dir = mkdtempSync(join(tmpdir(), "canvas-sheet-preflight-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "frame.png");
    writeFileSync(file, "frame bytes");
    const referenceBindings = Array.from({ length: 10 }, (_, i) => ({
        id: `ref-${i}`, assetId: `ref-${i}`, label: `ref-${i}`, storageKey: `image:${i}`,
        role: i < 2 ? "storyboard" : "prop", mediaType: "image", enabled: true, usage: "reference",
    }));
    const project = makeProject("[Shot 1] <Picture 1> 起始。 [Shot 2] <Picture 2> 转场。");
    const segment = project.nodes[0].metadata.segments[0];
    Object.assign(segment, { taskMode: "ref2va", storyboardCompositeEnabled: true, referenceBindings });
    const capture = (omitPanel = false) => captureCanvasInputs(project as any, production, ["segment:CLIP"], {},
        key => omitPanel && key === "image:1" ? null : { filePath: file, sha256: "a".repeat(64) });
    const ready = capture();
    assert.equal(ready.targets.length, 1, JSON.stringify(ready.blockedTargets));
    assert.equal(Object.keys((ready.project as any).canvasReferenceDigests).length, 10);
    assert.match(capture(true).blockedTargets[0]?.message || "", /第 2 格缺少可用图片/);
});

test("batch production keeps tight formal dialogue as a target-specific warning", () => {
    const data = structuredClone(production);
    data.director.source.shots[0].duration_frames = 96;
    data.director.source.utterances = [{ id: "LINE1", text: "灭了这个圣殿。", start: { shotId: "SHOT", localFrame: 84 }, end: { shotId: "SHOT", localFrame: 96 } }];
    const result = captureCanvasInputs(makeProject("正式画面与对白描述。") as any, data, ["segment:CLIP"], {}, () => null);
    assert.equal(result.targets.length, 1);
    assert.equal(result.warnings[0].dialogue?.utteranceId, "LINE1");
    assert.equal(result.warnings[0].dialogue?.text, "灭了这个圣殿。");
    assert.equal(result.warnings[0].dialogue?.availableSeconds, 0.5);
    assert.deepEqual(result.warnings.map(warning => [warning.targetId, warning.code]), [
        ["segment:CLIP", "DIALOGUE_WINDOW_TIGHT"], ["segment:CLIP", "DIALOGUE_CLIP_TAIL_TIGHT"],
    ]);
});

test("Studio batch preflight reports the old citation even when another asset is still a dependency", () => {
    const project = makeProject("Use the red cup in <Picture 1>."), source = structuredClone(production);
    source.director.assets = { PENDING: { nodeId: "IMAGE" } };
    const rows = ["cup", "jar"].map(id => ({ id, assetId: id, role: "prop", mediaType: "image", storageKey: "image:" + id }));
    const old = { ...project.nodes[0].metadata.segments[0], taskMode: "ref2va", productionClipProjection: { targetId: "CLIP" }, referenceBindings: rows };
    const next = { ...old, referenceBindings: [rows[1], { id: "await", assetId: "PENDING", sourceNodeId: "IMAGE", mediaType: "image" }] };
    Object.assign(project.nodes[0].metadata.segments[0], next, referencePromptEditPatch({}, old, next));
    for (const targets of [["segment:CLIP"], ["segment:CLIP", "asset:PENDING"]]) {
        const captured = captureCanvasInputs(project as any, source, targets, {}, () => null);
        assert.ok(captured.blockedTargets.some(item => item.targetId === "segment:CLIP" && item.code === REFERENCE_PROMPT_IDENTITY_ISSUE && item.message.includes("cup")));
        assert.ok(!captured.targets.some(item => item.id === "segment:CLIP"));
    }
});
