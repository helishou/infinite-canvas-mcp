import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import { productionToolSchemas } from "@basketikun/canvas-agent/drama/production-tools";
import { h3Prompt } from "../../tests/h3-prompt.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { directorHash } from "./director.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import { EpisodeProductionService } from "./production.js";

test("formal H3 Picture replacement, drag, insert, unlink and re-add survive preparation and cold reads", async t => {
    const dir = mkdtempSync(join(tmpdir(), "formal-picture-lifecycle-"));
    const file = join(dir, "episode.sqlite");
    let db = new BackendDatabase(file);
    t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });
    const service = () => new EpisodeProductionService(db, undefined, dir, false, () => {});
    const prepare = (key: string) => new EpisodeProductionRunner(service(), createStores(db), {} as CanvasGenerationService)
        .prepareTargets("ep", service().get("ep").revision, ["segment:formal"], key);
    const project = () => db.getCanvasProject("cv")!;
    const address = () => {
        const group = service().get("ep").draft.clipGroups.find(g => g.id === "formal")!;
        return { projectId: "cv", nodeId: group.nodeId!, segmentId: group.segmentId!, expectedCanvasRevision: Number(project().revision) };
    };
    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        subject_registry: [], character_registry: [], scene_registry: [], asset_plan: [], utterances: [],
        script_scenes: [{ id: "room", scene_id: "room", blocks: [{ id: "block", kind: "action", text: "A visitor examines the shelf." }] }],
        shots: [{ id: "shot", scene_id: "room", timeline_id: "main", story_order: 0, duration_frames: 96, subject_usages: [], keyframes: [], utterance_refs: [] }],
        segments: [{ id: "formal", shot_ids: ["shot"], mode: "Ref2VA" }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    db.upsertCanvasFolder({ id: "drama", name: "Test", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: "cv", title: "Episode", nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: "cv" });
    await service().edit("ep", { operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production",
        director: { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "4.3.9" },
            source, sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} } }] });
    await prepare("prepare-empty");
    const media = (id: string, version = id) => ({ id, assetId: "asset-" + id, label: id,
        mediaType: "image", role: "prop", usage: "reference", enabled: true, storageKey: "image:" + version, mediaBinding: "fixed_archive" });
    const jar = media("jar"), cup = media("cup"), newCup = media("cup", "cup-v2"), frame = media("frame");
    // Distinct archived keys and persistent catalog rows, not fake getMediaFile lookups.
    for (const row of [jar, cup, newCup, frame]) {
        const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><title>' + row.storageKey + '</title></svg>');
        const path = join(dir, encodeURIComponent(row.storageKey) + ".svg");
        writeFileSync(path, bytes);
        db.upsertMediaFile({ storageKey: row.storageKey, filePath: path, mimeType: "image/svg+xml", bytes: bytes.length,
            width: 16, height: 16, durationMs: null, createdAt: new Date().toISOString() });
    }
    type Picture = ReturnType<typeof media>;
    const clip = () => {
        const { nodeId, segmentId } = address();
        return (project().nodes as {id: string; metadata: {segments: Record<string, any>[]}}[]).find(n => n.id === nodeId)!
            .metadata.segments.find(r => r.id === segmentId)!;
    };
    const check = (pictures: Picture[], prose: string) => {
        const live = clip(), compiled = compileReferenceSubmission(project(), live);
        assert.deepEqual(compiled.references.map(r => [r.id, r.storageKey, r.ordinal]),
            pictures.map((r, i) => [r.id, r.storageKey, i + 1]));
        assert.equal(live.prompt || "", prose);
        assert.equal(createStores(db).tasks.list().length, 0);
        assert.ok(db.getMediaFile(jar.storageKey), "unlink does not remove archived media");
    };
    const act = async (key: string, pictures: Picture[], prose: string,
        list?: {additions: Picture[]; excluded?: Picture[]}, newProse?: string, override = false) => {
        const ops = [{ type: "set_segment_reference_policy", segmentId: "formal", canvasEdit: address(),
            mode: "manual", order: pictures.map(p => p.id), disabled: [], ...(list && { additionsMode: "replace", ...list }) },
            ...(newProse ? [{ type: "set_director_clip_prompt", shotId: "shot", prompt: newProse, confirmed: true,
                ...(override && { allowDirectClipEdit: true, reason: "Remove the jar citation when unlinking its Picture." }) }] : [])];
        const {kind: _kind, id: _id, ...request} = productionToolSchemas.production_edit.parse({
            kind: "episode", id: "ep", expectedRevision: service().get("ep").revision, operationId: key, ops });
        await service().edit("ep", request);
        check(pictures, prose);
        await prepare("reproject-" + key);
        db.close();
        db = new BackendDatabase(file);
        check(pictures, prose);
    };
    const both = (jarSlot: number, cupSlot: number) => h3Prompt(`The visitor lifts the jar in <Picture ${jarSlot}> beside the cup in <Picture ${cupSlot}>.`);
    await act("initial", [jar, cup], both(1, 2), { additions: [jar, cup] }, both(1, 2));
    await act("replace", [jar, newCup], both(1, 2), { additions: [jar, newCup], excluded: [cup] });
    await act("drag", [newCup, jar], both(2, 1));
    await act("insert", [newCup, frame, jar], both(3, 1), { additions: [jar, newCup, frame] });
    await act("remove-uncited", [newCup, jar], both(2, 1), { additions: [jar, newCup], excluded: [frame] });
    const cupOnly = h3Prompt("The visitor puts down the cup in <Picture 1>.");
    await act("remove-cited", [newCup], cupOnly, { additions: [newCup], excluded: [jar] }, cupOnly, true);
    await act("readd", [jar, newCup], h3Prompt("The visitor puts down the cup in <Picture 2>."), { additions: [jar, newCup] });
    const policy = (service().get("ep").draft.director!.source.segments as Record<string, any>[])[0].referenceOverrides;
    assert.deepEqual(policy.additions.map((r: Picture) => r.storageKey).sort(), [jar.storageKey, newCup.storageKey].sort());
    assert.deepEqual(policy.excluded.map((r: Picture) => r.storageKey).sort(), [cup.storageKey, frame.storageKey].sort());
});
