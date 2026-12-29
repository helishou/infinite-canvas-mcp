import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archivedMediaDigest, selectedVideoArchiveDigest } from "./archived-media-digest.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { projectH3Submission } from "./h3-child-submission.js";
import { H3ChildMedia } from "./h3-child-media.js";
import { compileH3Submission } from "./h3-clip-compilation.js";
import { normalizeInput, type H3Segment } from "./h3-run-input.js";

test("计划身份复用归档摘要，不在同步预检里重读文件内容", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-ref-digest-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "reference.mp4");
    const content = "not the archived bytes";
    fs.writeFileSync(file, content);
    const archived = "a".repeat(64);
    // 即使文件内容与归档摘要不同，也只使用入库时算好的摘要；真实字节在提交前另行异步核验。
    assert.equal(archivedMediaDigest({ filePath: file, sha256: archived }), archived);
    assert.equal(archivedMediaDigest(null), null);
    assert.equal(archivedMediaDigest({ filePath: path.join(dir, "missing.mp4"), sha256: archived }), null);
    // 旧记录缺摘要时才回退重算，保持既有语义。
    const fallback = createHash("sha256").update(content).digest("hex");
    assert.equal(archivedMediaDigest({ filePath: file, sha256: null }), fallback);
    assert.equal(archivedMediaDigest({ filePath: file }), fallback);
});

test("an aliased live scene absent from the catalog snapshot stays protected by the frozen plan", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-scene-"));
    const db = new BackendDatabase(":memory:");
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const stores = createStores(db);
    const sha256 = createHash("sha256").update("river").digest("hex");
    for (const id of ["base", "copy"]) {
        const filePath = path.join(dir, id + ".png");
        fs.writeFileSync(filePath, "river");
        db.upsertMediaFile({ filePath, storageKey: "image:" + id, sha256, mimeType: "image/png", bytes: 5,
            width: null, height: null, durationMs: null, createdAt: new Date().toISOString() });
    }
    const ref = { mediaType: "image", label: "River", role: "scene", enabled: true, usage: "reference", tags: [] };
    const segment: H3Segment = { id: "s", taskMode: "ref2va", prompt: "River <Picture 1> <Picture 2>", referenceBindings: [
        { ...ref, id: "a", assetId: "a", storageKey: "image:base" },
        { ...ref, id: "b", assetId: "b", storageKey: "image:old", sourceNodeId: "live" },
    ] };
    stores.projects.create({ id: "p", connections: [], nodes: [
        { id: "n", type: "minimax-h3", metadata: { segments: [segment] } },
        { id: "live", type: "scene", metadata: { sceneImage: { storageKey: "image:copy" } } },
    ] });
    const input = { projectId: "p", nodeId: "n", segmentId: "s" };
    const planner = new H3RunPlanner(stores);
    const preview = planner.preview(input);
    assert.deepEqual(preview.clips[0].referenceMap.map(r => r.storageKey), ["image:base"]);
    const { runPlan } = planner.prepare(normalizeInput({ ...input, expectedPlanHash: preview.planHash }), () => {});
    assert.equal(runPlan.referenceDigests?.["image:copy"], sha256);
    const { sceneDigest } = planner.clips.read({ ...input, runPlan }, runPlan.plans[0]);
    const { compilation, editableReferences } = compileH3Submission(runPlan.project, segment, "ref2va", sceneDigest);
    assert.equal(compilation.references.length, 1);
    assert.deepEqual(editableReferences.map(r => r.storageKey), ["image:base", "image:copy"]);
    // Simulate an old queued run where integrity hashes were not marked as indexed.
    const legacyPlan = { ...runPlan.plans[0], sceneDigestKeys: undefined };
    const legacy = planner.clips.read({ ...input, runPlan }, legacyPlan);
    assert.equal(legacy.sceneDigest("image:copy"), sha256);
    db.db.prepare("UPDATE media_files SET sha256 = NULL WHERE storage_key = ?").run("image:copy");
    assert.equal(legacy.sceneDigest("image:copy"), undefined);
    assert.equal(sceneDigest("image:copy"), sha256, "a new run freezes its preview identity");
    fs.writeFileSync(path.join(dir, "copy.png"), "other");
    await assert.rejects(new H3ChildMedia(stores).verifyFrozenReferences({ ...input, runPlan }, editableReferences), /参考文件在提交前已变化：image:copy/);
});

test("queued sheet-enabled Clips retain their original slots; only new runs can merge their scenes", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const segment = {
        id: "s", taskMode: "ref2va", storyboardCompositeEnabled: true, prompt: "River <Picture 1> <Picture 2>",
        referenceBindings: ["a", "b"].map(id => ({
            id, assetId: id, mediaType: "image", role: "scene", storageKey: "image:river", label: "River",
            enabled: true, usage: "reference", tags: [],
        })),
    };
    const project = { id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [segment] } }], referenceCatalog: [] };
    const input = { projectId: "p", nodeId: "n", segmentId: "s" };
    const old = { nodeId: "n", segmentId: "s", segmentIndex: 0 };
    const planner = new H3RunPlanner(stores);
    for (const plan of [old, { ...old, sceneDigestKeys: [] }]) {
        const clip = planner.clips.read({ ...input, runPlan: { version: 1, project, plans: [plan], defaults: {} } }, plan);
        const submission = projectH3Submission(clip, { taskMode: "ref2va", styleTemplateId: null }, {});
        assert.equal(submission.editableReferences.length, 2);
        assert.equal(submission.selected.imageRefs.length, plan === old ? 2 : 1);
        assert.equal(submission.promptFor(0), plan === old ? segment.prompt : "River <Picture 1> <Picture 1>");
    }
});

test("new frozen plans preserve intentional same-file scene Pictures; old queued plans keep their original numbering", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const referenceBindings = ["east", "west"].map(id => ({
        id, assetId: id, label: id, mediaType: "image", role: "scene", storageKey: "image:river",
        subjectId: "river", pictureBindingId: id + "-formal", enabled: true, usage: "reference",
    }));
    const segment = { id: "s", taskMode: "ref2va", prompt: "East <Picture 1>; west <Picture 2>.", referenceBindings };
    stores.projects.create({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [segment] } }], connections: [] });
    const input = { projectId: "p", nodeId: "n", segmentId: "s" };
    const planner = new H3RunPlanner(stores);
    const preview = planner.preview(input);
    assert.deepEqual(preview.clips[0].referenceMap.map(ref => ref.id), ["east", "west"]);
    const { runPlan } = planner.prepare(normalizeInput({ ...input, expectedPlanHash: preview.planHash }), () => {});
    assert.equal(runPlan.plans[0].sceneIdentityVersion, 3);
    for (const [plan, expected] of [[runPlan.plans[0], ["east", "west"]], [
        { ...runPlan.plans[0], sceneIdentityVersion: undefined }, ["east"],
    ]] as const) {
        const clip = planner.clips.read({ ...input, runPlan }, plan);
        const submitted = projectH3Submission(clip, { taskMode: "ref2va" }, {});
        assert.deepEqual(submitted.selected.imageRefs.map(ref => ref.id), expected);
        assert.deepEqual(submitted.editableReferences.map(ref => ref.id), ["east", "west"]);
        assert.equal(submitted.promptFor(0), expected.length === 2 ? segment.prompt : "East <Picture 1>; west <Picture 1>.");
    }
});

test("all 120 authored orders preserve each Picture across sheet composition and scene deduplication", () => {
    function* orders(ids: string[]): Generator<string[]> {
        if (!ids.length) { yield []; return; }
        for (const id of ids) for (const rest of orders(ids.filter(other => other !== id))) yield [id, ...rest];
    }
    for (const order of orders(["panel-a", "panel-b", "river", "copy", "layout"])) {
        const referenceBindings = order.map(id => ({
            id, assetId: id, label: id, storageKey: "image:" + id,
            mediaType: "image", role: id.startsWith("panel") ? "storyboard" : id === "layout" ? "other" : "scene",
            enabled: true, usage: "reference", tags: [],
        }));
        const token = (id: string) => `<Picture ${order.indexOf(id) + 1}>`;
        const prompt = `[Shot 1] ${token("panel-a")}\n[Shot 2] ${token("panel-b")}\nRiver ${token("river")} ${token("copy")}, layout ${token("layout")}`;
        const { compilation, composite, editableReferences } = compileH3Submission({}, {
            prompt, storyboardCompositeEnabled: true, referenceBindings,
        }, "ref2va", () => "a".repeat(64));
        assert.deepEqual(composite?.sourceBindingIds, ["panel-a", "panel-b"]);
        assert.equal(editableReferences.length, 5);
        assert.equal(compilation.references.length, 3);
        const ordinal = (role: string) => compilation.references.find(r => r.role === role)?.ordinal;
        const river = `<Picture ${ordinal("scene")}>`;
        assert.ok(compilation.compiledPrompt.startsWith(
            `[Shot 1] <Picture 1>\n[Shot 2] <Picture 1>\nRiver ${river} ${river}, layout <Picture ${ordinal("other")}>`,
        ), order.join(", "));
    }
});

test("a derived sheet prompt cannot clear an unresolved outfit citation in the actual authored text", () => {
    const prompt = "  [Shot 1] <Picture 1>\n[Shot 2] <Picture 2>\n";
    const input = { prompt, storyboardCompositeEnabled: true,
        productionClipProjection: { outfitPromptConflict: createHash("sha256").update(prompt).digest("hex") },
        referenceBindings: ["a","b"].map(id => ({id, assetId:id, label:id, storageKey:"image:"+id,
            role:"storyboard", mediaType:"image", enabled:true, usage:"reference", tags:[]})),
    };
    const { compilation, composite } = compileH3Submission({}, input, "ref2va");
    assert.deepEqual(composite?.sourceBindingIds, ["a","b"]);
    assert.ok(compilation.issues.some(issue => issue.severity === "error" && issue.code === "shot_outfit_prompt_stale"));
});

test("stable authored Picture IDs select composite panels after canonical reference ordering", () => {
    const references = [
        { id: "river", role: "scene", label: "澜河河底", subjectId: "scene-river" },
        { id: "b", role: "storyboard", label: "镜头二" },
        { id: "a", role: "storyboard", label: "镜头一" },
    ].map(ref => ({ ...ref, assetId: ref.id, mediaType: "image", storageKey: "image:" + ref.id, enabled: true, usage: "reference", tags: [] }));
    const prompt = "subject_definitions:\n{{subject:scene-river}} is 澜河河底 in {{picture:river}}.\nsummary:\nThe river.\ndetailed_description:\n[Shot 1] {{picture:a}} over the river.\n[Shot 2] {{picture:b}} by the bank.";
    const { compilation, composite } = compileH3Submission({}, {
        id: "clip", prompt, productionClipProjection: { targetId: "formal-clip" },
        storyboardCompositeEnabled: true, referenceBindings: references,
        storyboardShots: [{ referenceBindingId: "a" }, { referenceBindingId: "b" }],
    }, "ref2va");
    assert.deepEqual(composite?.sourceBindingIds, ["a", "b"]);
    assert.deepEqual(compilation.references.map(ref => [ref.id, ref.token]), [["a", "<Picture 1>"], ["river", "<Picture 2>"]]);
    assert.deepEqual(compilation.subjectMap.map(ref => [ref.id, ref.ordinal, ref.pictures]), [["scene-river", 1, [2]]]);
    assert.match(compilation.compiledPrompt, /\[Shot 1\] <Picture 1> over the river\.\n\[Shot 2\] <Picture 1> by the bank\./);
    assert.equal(compilation.issues.filter(issue => issue.severity === "error").length, 0);
});

test("selected video review validates actual bytes even with a retained catalog hash",t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"selected-review-digest-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const filePath=path.join(dir,"video.mp4");
    const original=Buffer.from("video A");
    fs.writeFileSync(filePath,original);
    const sha256=createHash("sha256").update(original).digest("hex");
    assert.equal(selectedVideoArchiveDigest({filePath,sha256}),sha256);
    fs.writeFileSync(filePath,Buffer.from("video B"));
    assert.equal(selectedVideoArchiveDigest({filePath,sha256}),null);
    assert.equal(archivedMediaDigest({filePath,sha256}),sha256,"planning uses its frozen catalog, not review trust");
});

test("new runs coalesce a full scene/cast mirror, while an accepted v2 plan retains its original character slots", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const first = ["room", "actor", "dragon"].map((id, index) => ({
        id, assetId: id, subjectId: id, label: id, storageKey: "image:" + id,
        mediaType: "image", role: index ? "character_identity" : "scene", enabled: true, usage: "reference",
    }));
    const referenceBindings = [...first, ...first.map(row => ({ ...row, id: row.id + "-copy" }))];
    const segment = { id: "s", taskMode: "ref2va", prompt: "Use <Picture 4> <Picture 5> <Picture 6>.",
        referenceBindings, referenceOrder: referenceBindings.map(row => row.id) };
    stores.projects.create({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [segment] } }], connections: [] });
    const input = { projectId: "p", nodeId: "n", segmentId: "s" };
    const planner = new H3RunPlanner(stores);
    const preview = planner.preview(input);
    assert.deepEqual(preview.clips[0].referenceMap.map(ref => ref.id), ["room", "actor", "dragon"]);
    const { runPlan } = planner.prepare(normalizeInput({ ...input, expectedPlanHash: preview.planHash }), () => {});
    const current = projectH3Submission(planner.clips.read({ ...input, runPlan }, runPlan.plans[0]), { taskMode: "ref2va" }, {});
    assert.deepEqual(current.selected.imageRefs.map(ref => ref.id), ["room", "actor", "dragon"]);
    assert.equal(current.promptFor(0), "Use <Picture 1> <Picture 2> <Picture 3>.");
    assert.equal(current.editableReferences.length, 6);
    const historical = projectH3Submission(planner.clips.read({ ...input, runPlan },
        { ...runPlan.plans[0], sceneIdentityVersion: 2 }), { taskMode: "ref2va" }, {});
    assert.deepEqual(historical.selected.imageRefs.map(ref => ref.id), ["room", "actor", "dragon", "actor-copy", "dragon-copy"]);
    assert.equal(historical.promptFor(0), "Use <Picture 1> <Picture 4> <Picture 5>.");
});
