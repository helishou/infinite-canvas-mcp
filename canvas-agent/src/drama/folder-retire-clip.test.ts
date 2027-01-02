import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { initFolderProject, readFolderProject, hashFolderFile } from "./folder-project.js";
import { applyFolderStructuralTransaction } from "./folder-transactions.js";
import { previewFolderRetireClip, applyFolderRetireClip } from "./folder-structure.js";
import { listFolderEditSnapshots, readFolderEditSnapshot } from "./folder-edit-history.js";

const episodeId = "episode-retire-test";
const base = "episodes/" + episodeId;
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

function makeProject(t: test.TestContext) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-retire-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const root = path.join(temp, "独立制作工程 [退役验收]");
    initFolderProject(root, { id: "retire-test", title: "退役验收" });
    const write = (relative: string, content: string) => {
        const dest = path.join(root, relative);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, "utf8");
    };
    const shots = Array.from({ length: 6 }, (_, i) => ({ id: "shot-" + (i + 1), duration: 5, characters: [] }));
    const clips = [
        { id: "clip-a", shotIds: ["shot-1", "shot-2"] },
        { id: "clip-b", shotIds: ["shot-3"] },
        { id: "clip-c", shotIds: ["shot-4", "shot-5", "shot-6"] },
    ];
    write(base + "/episode.json", json({ id: episodeId, title: "退役验收集", scenes: ["opening"],
        boundaries: [{ from: "clip-a", to: "clip-b", tailFrame: true, motionContext: false, reason: "顺序" }, { from: "clip-b", to: "clip-c", tailFrame: true, motionContext: false, reason: "顺序" }] }));
    write(base + "/script.md", "原文保持不变");
    write(base + "/scenes/opening.json", json({ id: "opening", shots, clips }));
    for (const c of ["a", "b", "c"]) write(base + "/prompts/clip-" + c + ".md", "片段 " + c + " 的正式提示词\n");
    write(base + "/selections.json", json({ "clip-b": { file: "media/videos/history.mp4" } }));
    write("media/videos/history.mp4", "historical-output-fake-media");
    write("project.json", json({ formatVersion: 1, id: "retire-test", title: "退役验收", episodes: [episodeId] }));
    return { root, read: (p: string) => fs.readFileSync(path.join(root, p), "utf8"), exists: (p: string) => fs.existsSync(path.join(root, p)) };
}

test("formal retirement removes the prompt inside the transaction and preserves recoverable bytes", t => {
    const { root, read, exists } = makeProject(t);
    const beforeSha = hashFolderFile(root, base + "/prompts/clip-b.md");
    const plan = previewFolderRetireClip(root, { episodeId, clipId: "clip-b", reason: "验收：正式退役", reviewAcknowledged: true });
    assert.ok(plan.reviewRequired.some(x => x.includes("formal selection")), "selection must be flagged for review");
    const result = applyFolderRetireClip(root, plan);
    assert.equal(result.status, "applied");
    assert.ok(result.writes >= 3);
    assert.equal(exists(base + "/prompts/clip-b.md"), false, "retired prompt file must be gone");
    const scene = JSON.parse(read(base + "/scenes/opening.json"));
    assert.equal(scene.clips.some((c: { id: string }) => c.id === "clip-b"), false, "clip removed from formal graph");
    assert.equal(scene.shots.some((s: { id: string }) => s.id === "shot-3"), false, "retired shots removed");
    const row = scene.clipLineage.find((x: { sourceClip: { id: string } }) => x.sourceClip?.id === "clip-b");
    assert.ok(row, "lineage row recorded");
    assert.equal(row.kind, "retire-clip");
    assert.equal(row.sourcePrompt.path, base + "/prompts/clip-b.md");
    assert.equal(row.sourcePrompt.sha256, beforeSha);
    assert.ok(row.sourceShots?.length, "source shots preserved in lineage");
    const selections = JSON.parse(read(base + "/selections.json"));
    assert.equal(Object.hasOwn(selections, "clip-b"), false, "selection removed");
    const episode = JSON.parse(read(base + "/episode.json"));
    assert.equal(episode.boundaries.some((b: { from: string }) => b.from === "clip-b" || b.to === "clip-b"), false, "boundaries cleaned");
    // Recoverable: the before-snapshot history objects must contain the exact retired bytes.
    const snapshot = listFolderEditSnapshots(root).find(s => s.kind === "before" && s.operationId === plan.id);
    assert.ok(snapshot, "before snapshot recorded");
    const files = readFolderEditSnapshot(root, snapshot!.id).files;
    assert.ok(files[base + "/prompts/clip-b.md"], "retired bytes recorded in history");
    // Poststate project reads cleanly without the retired file.
    const project = readFolderProject(root);
    assert.equal(Object.hasOwn(project.episodes[episodeId].prompts, "clip-b"), false);
});

test("double retirement is rejected as already retired", t => {
    const { root } = makeProject(t);
    const plan = previewFolderRetireClip(root, { episodeId, clipId: "clip-b", reason: "第一次退役", reviewAcknowledged: true });
    applyFolderRetireClip(root, plan);
    assert.throws(() => previewFolderRetireClip(root, { episodeId, clipId: "clip-b", reason: "第二次退役", reviewAcknowledged: true }), /already been retired|Unknown folder Clip/);
});

test("retirement without removing formal references is rejected", t => {
    const { root } = makeProject(t);
    // Hand-build a transaction that deletes the prompt but keeps the clip referenced.
    const before = readFolderProject(root, { includeSourceFiles: true });
    const promptPath = base + "/prompts/clip-b.md";
    const transaction = {
        version: 1 as const, kind: "structural" as const, id: "f".repeat(64),
        projectId: before.project.id, inputs: { ...before.inputHashes },
        postHashes: Object.fromEntries(Object.entries(before.inputHashes).filter(([file]) => file !== promptPath)),
        changes: [{ path: promptPath, before: before.sourceFiles![promptPath], after: null, reason: "绕过结构更新的删除必须被拒绝" }],
    };
    assert.throws(() => applyFolderStructuralTransaction(root, transaction, () => { }), /Folder inputs changed|must be absent from the poststate|no matching lineage/);
});

test("interrupted commit resumes without re-prompting and ends consistent", t => {
    const { root, read } = makeProject(t);
    const plan = previewFolderRetireClip(root, { episodeId, clipId: "clip-b", reason: "中断恢复验收", reviewAcknowledged: true });
    // Simulate a crash after the scene update was journaled as completed but
    // before the prompt deletion ran: write the engine's own journal shape.
    const journalPath = path.join(root, ".canvas", "transactions", "journal-" + plan.id + ".json");
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    fs.writeFileSync(journalPath, JSON.stringify({
        version: 1, kind: "structural", planId: plan.id, projectId: plan.projectId,
        changes: plan.changes.map(c => ({ path: c.path, beforeSha256: c.before === null ? null : createHash("sha256").update(c.before).digest("hex"), afterSha256: c.after === null ? null : createHash("sha256").update(c.after as string).digest("hex") })),
        completed: [base + "/selections.json", base + "/episode.json", base + "/scenes/opening.json"],
        createdAt: new Date().toISOString(),
    }, null, 2) + "\n");
    // Apply the scene updates the journal claims completed (mid-crash reality).
    for (const c of plan.changes) if (c.after !== null && c.path !== base + "/prompts/clip-b.md") fs.writeFileSync(path.join(root, c.path), c.after, "utf8");
    const result = applyFolderRetireClip(root, plan);
    assert.equal(result.status, "applied");
    assert.equal(fs.existsSync(path.join(root, base + "/prompts/clip-b.md")), false, "prompt removed after resume");
    const scene = JSON.parse(read(base + "/scenes/opening.json"));
    assert.ok(scene.clipLineage.find((x: { sourceClip: { id: string } }) => x.sourceClip?.id === "clip-b"));
});
