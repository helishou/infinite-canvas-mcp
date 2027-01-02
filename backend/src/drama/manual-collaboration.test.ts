import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { h3Prompt } from '../../tests/h3-prompt.js';
import { BackendDatabase, type RuntimeTask } from '../db.js';
import { CanvasVideoDispatcher, type CanvasVideoGenerationInput } from '../canvas/video-dispatcher.js';
import { H3_DEFAULT_SELECTED_VIDEO_MODEL } from '../canvas/h3-run-input.js';
import { createStores } from '../stores/index.js';
import { BackendEventBus } from '../events.js';
import { EpisodeProductionService } from './production.js';
import { EpisodeProductionRunner } from './production-runner.js';
import { NativeProductionGeneration } from './native-generation.js';
import { CanvasH3Runner } from '../canvas/h3-runner.js';
import { CanvasGenerationService as GenerationService } from '../canvas/generation-service.js';
import { captureCanvasInputs, effectiveTargetInput, inputHash } from './canvas-inputs.js';
import { mergeDirectorInput, adoptedDirectorFields } from './input-merge.js';
import { emptyEpisodeProduction } from '@basketikun/canvas-agent/drama/production-contract';
import type { CanvasGenerationService } from '../canvas/generation-service.js';
import { directorHash, projectDirector, withoutDirectorProjection } from './director.js';

function fixture(t: test.TestContext, persisted = false) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-manual-'));
    const file = persisted ? path.join(directory, 'db.sqlite') : ':memory:';
    const db = new BackendDatabase(file), stores = createStores(db), events = new BackendEventBus();
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: 'drama', name: 'Drama', isDrama: true, createdAt: new Date().toISOString() });
    const frameFile = path.join(directory, 'reference.png'); fs.writeFileSync(frameFile, 'reference');
    db.upsertMediaFile({ storageKey: 'ref', filePath: frameFile, mimeType: 'image/png', bytes: 9, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: 'canvas', nodes: [
        { id: 'reference', type: 'image', metadata: { storageKey: 'ref' } },
        { id: 'image', type: 'image', metadata: { prompt: 'My image prompt', model: 'test-image', comfyParams: { quality: 'high' } } },
        { id: 'h3', type: 'minimax-h3', metadata: { segments: [{ id: 'clip', taskMode: 't2v', prompt: 'My edited dialogue and camera', duration: 5, aspectRatio: '16:9', sampler: 'euler' }] } },
    ], connections: [{ id: 'ref-edge', fromNodeId: 'reference', toNodeId: 'image', order: 0 }] });
    db.upsertDramaEpisode({ id: 'ep', dramaId: 'drama', episodeNumber: 1, title: 'Episode', synopsis: '', canvasId: 'canvas' });
    const data = emptyEpisodeProduction();
    data.settings.imageModel = 'test-image';
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        ledger: { contract_version: 2, facts: [], timelines: [{ id: 'main', start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] },
        character_registry: [], subject_registry: [], scene_registry: [{ id: 'room', name: 'Room' }],
        script_scenes: [{ id: 'scene', scene_id: 'room', scene_name: 'Room', text: 'A scene', beat_ids: ['beat'] }],
        asset_plan: [{ asset_id: 'A', asset_name: 'Image', version: 'v1', depends_on: [] }, { asset_id: 'R', asset_name: 'Reference', version: 'v1', depends_on: [] }],
        shots: [{ id: 'S', source_scene_id: 'scene', scene_id: 'room', story_beat_ids: ['beat'], timeline_id: 'main', story_order: 0,
            duration_frames: 120, visual: 'A person in a room', camera: { framing: 'MS', attention_subject_ids: [] }, subject_usages: [],
            keyframes: [{ id: 'KF', assetId: 'R', sourceNode: { projectId: 'canvas', nodeId: 'reference' }, selection: { mode: 'latest_success' }, anchor: 'opening', subjectIds: [], retain: [], exclude: [], requiredForSubmission: false }], utterance_refs: [] }],
        segments: [{ id: 'G', timeline_id: 'main', shot_ids: ['S'], mode: 'T2VA' }] };
    data.director = { schemaVersion: 1, engine: { commit: 'a'.repeat(40), patchVersion: 'test', runtimeId: 'test', version: 'test' },
        source, executionAuthorized: false, sourceHash: directorHash(source), artifacts: [], modules: {}, unresolved: [], workflow: {}, boundaries: [],
        assets: { A: { nodeId: 'image', version: 'v1', status: 'planned' }, R: { nodeId: 'reference', storageKey: 'ref', version: 'v1', status: 'generated' } }, shotInputs: {} };
    projectDirector(data);
    const canvas = db.getCanvasProject('canvas')!;
    db.applyCanvasProjectOperations('canvas', Number(canvas.revision), [{ type: 'update_node', id: 'h3', metadata: { productionOwnerId: 'ep', productionOwnerKind: 'episode',
        segments: [{ id: 'clip', taskMode: 't2v', prompt: 'My edited dialogue and camera', duration: 5, aspectRatio: '16:9', sampler: 'euler',
            productionClipProjection: { targetId: 'G', sourceHash: data.director.sourceHash } }] } }], { runtimeWrite: true });
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('ep',0,?,NULL,0,?)").run(JSON.stringify(withoutDirectorProjection(data)), new Date().toISOString());
    const service = new EpisodeProductionService(db, events, undefined, false, () => {});
    const observer = new NativeProductionGeneration(db, stores, service, new EpisodeProductionService(db, events, undefined, true, () => {}), events);
    const project = () => stores.projects.get('canvas')!;
    return { db, stores, events, service, observer, data, project, directory, file };
}

test('unpublished edited Clip and image run from current saved input with unapproved references', t => {
    const f = fixture(t);
    const project = f.project();
    const original = (project.nodes as Record<string, any>[]).find(node => node.id === 'reference')!;
    const scene = { ...original, type: 'scene', metadata: { sceneImage: { storageKey: 'ref' }, sceneColorCardPrompt: 'Unused palette notes', sceneColorPalette: ['#112233'] } };
    const projected = { ...project, nodes: (project.nodes as Record<string, any>[]).map(node => node === original ? scene : node) };
    const frozen = captureCanvasInputs(projected, f.data, ['asset:A'], {}, key => f.db.getMediaFile(key));
    assert.equal(frozen.targets[0].command.prompt, 'My image prompt');
    assert.deepEqual(frozen.targets[0].command.references?.map(ref => ref.storageKey), ['ref']);
    const image = f.observer.prepare({ mode: 'image', projectId: 'canvas', nodeId: 'image', prompt: 'stale caller prompt', model: 'stale caller model' });
    assert.equal(image.command.prompt, 'My image prompt');
    assert.equal(image.command.model, 'test-image');
    assert.deepEqual(image.command.references!.map(ref => ref.storageKey), ['ref']);
    assert.equal(image.context?.version, 0);
    assert.equal(image.command.params?.canvasFrozenInput, true);
    const clip = f.observer.prepare({ mode: 'video', operation: 'h3-run', projectId: 'canvas', nodeId: 'h3', segmentId: 'clip' });
    assert.equal(clip.context?.targets[0].targetId, 'G');
    assert.equal(f.stores.tasks.list().length, 0);
    assert.throws(() => f.observer.prepare({ mode: 'image', projectId: 'canvas', nodeId: 'image', expectedCanvasRevision: 999 }), /版本/);
});

test('formal smart image generation reads the current prompt editor, not a stale prompt mirror', t => {
    const f = fixture(t);
    const prompt = '  A still photograph.\n  ';
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'image', patch: { type: 'config' },
        metadata: { smart: true, generationMode: 'image', composerContent: prompt, prompt: 'Old image\n全片统一画风：an old style' } }]);
    const image = f.observer.prepare({ mode: 'image', projectId: 'canvas', nodeId: 'image', prompt: 'stale caller text' });
    assert.equal(image.command.prompt, prompt);
    assert.deepEqual(image.command.references?.map(ref => ref.storageKey), ['ref']);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { composerContent: '' } }]);
    assert.equal(effectiveTargetInput(f.project(), 'image').prompt, '', 'clearing the editor must not revive old text');
});

test('three-way merge preserves manual prompt and atomic references while updating unrelated fields', () => {
    const baseline = { prompt: inputHash('old'), title: inputHash('old title'), referenceBindings: inputHash(['A']), storyboardShots: inputHash(['S']), duration: inputHash(5) };
    const current = { prompt: 'manual', title: 'old title', referenceBindings: ['B'], storyboardShots: ['M'], duration: 6 };
    const next = { prompt: 'director update', title: 'new title', referenceBindings: ['C'], storyboardShots: ['N'], duration: 7 };
    const groups = [['prompt'], ['title'], ['referenceBindings', 'storyboardShots', 'duration']];
    const merged = mergeDirectorInput(current, next, baseline, groups);
    assert.equal(merged.merged.prompt, 'manual'); assert.equal(merged.merged.title, 'new title');
    assert.deepEqual(merged.merged.referenceBindings, ['B']); assert.equal(merged.merged.duration, 6);
    assert.deepEqual(adoptedDirectorFields(current, { nextValues: next, fieldGroups: groups }, ['duration']).patch, { referenceBindings: ['C'], storyboardShots: ['N'], duration: 7 });
    assert.deepEqual(mergeDirectorInput(next, next, baseline, groups).manualFields, []);
    assert.equal(mergeDirectorInput(current, next, undefined, groups).merged.prompt, 'manual');
});

test('batch snapshot is read-only, defaults to canvas, replays after edits, and resumes the original scope', async t => {
    const f = fixture(t), before = JSON.stringify(f.project());
    const request = { runId: 'run', idempotencyKey: 'run', expectedRevision: 0, targets: ['asset:A', 'segment:G'], scope: 'selected' };
    const checked = await f.service.preflight('ep', { action: 'generate', request }) as any;
    assert.equal(checked.valid, true, JSON.stringify(checked)); assert.equal(checked.readyTargets.length, 2);
    assert.equal(JSON.stringify(f.project()), before); assert.equal(f.service.listBatches('ep').length, 0);
    const batch = f.service.startBatch('ep', { ...request, expectedPlanHash: checked.planHash });
    assert.equal(batch.executionSnapshot?.targets[0].command.prompt, 'My image prompt');
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { prompt: 'After batch start' } }]);
    assert.deepEqual(f.service.startBatch('ep', { ...request, expectedPlanHash: checked.planHash }), batch);
    f.service.pauseBatch('ep', batch.runId);
    assert.equal(f.service.resumeBatch('ep', batch.runId).executionSnapshot?.targets[0].command.prompt, 'My image prompt');
    assert.throws(() => f.service.startBatch('ep', { ...request, runId: 'other', idempotencyKey: 'other' }), /占用/);
    assert.throws(() => f.service.startBatch('ep', { ...request, targets: ['asset:R'] }), /idempotencyKey/);
});

test('invalid references block their own target without blocking independent clips or creating media tasks', t => {
    const f = fixture(t);
    fs.unlinkSync(path.join(f.directory, 'reference.png'));
    const snapshot = f.service.canvasExecution('ep', ['asset:A', 'segment:G']);
    assert.deepEqual(snapshot.targets.map(target => target.id), ['segment:G']);
    assert.equal(snapshot.blockedTargets[0].targetId, 'asset:A');
    assert.equal(f.stores.tasks.list().length, 0);
});

test('frozen H3 planning does not overwrite later canvas edits', t => {
    const f = fixture(t), runner = new CanvasH3Runner(f.stores, f.events);
    const frozen = structuredClone(f.project()), nextPrompt = h3Prompt('Next generation');
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { prompt: nextPrompt } }]);
    t.mock.method(runner as any, 'execute', async () => {});
    const task = runner.startFrozen({ projectId: 'canvas', nodeId: 'h3', segmentId: 'clip' }, 'frozen-h3', frozen, {});
    assert.equal((task.input.runPlan as any).project.nodes.find((node: any) => node.id === 'h3').metadata.segments[0].prompt, 'My edited dialogue and camera');
    assert.equal((f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0].prompt, nextPrompt);
});

function queuedH3Fixture(t: test.TestContext, beforeCompletion?: (f: ReturnType<typeof fixture>) => void) {
    const f = fixture(t);
    const dispatched: CanvasVideoGenerationInput[] = [];
    const dispatcher = {
        generationSettings: () => ({}),
        start(request: CanvasVideoGenerationInput, bind: (child: RuntimeTask) => void) {
            dispatched.push(request);
            const id = request.clientTaskId!;
            const child = f.stores.tasks.create(id, 'canvas-video', request, request.params!);
            bind(child);
            f.stores.media.store(Buffer.from('mock-video'), { name: id + '.mp4', storageKey: id, mimeType: 'video/mp4', category: 'output' });
            beforeCompletion?.(f);
            f.stores.tasks.update(id, { status: 'succeeded', progress: 1, result: { media: [{ url: '/media/' + id, storageKey: id, mimeType: 'video/mp4' }] } });
            return { taskId: id };
        },
    };
    const h3 = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    const generation = new GenerationService({} as never, f.stores, f.events, undefined, undefined, h3);
    const settingsKey = 'plugin:minimax-h3:defaults:v1';
    const oldPrompt = h3Prompt('The visitor steps into the room.'), newPrompt = h3Prompt('The visitor steps out again.');
    const write = (prompt: string) => f.stores.projects.applyOperations('canvas', undefined, [
        { type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { prompt } },
    ]);
    write(oldPrompt);
    f.stores.projects.applyOperations('canvas', undefined, [
        { type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { resultStorageKey: 'previous', result: '/media/previous', cacheFingerprint: 'previous-cache' } },
    ], { runtimeWrite: true });
    const request = { runId: 'queued', idempotencyKey: 'queued', expectedRevision: 0, targets: ['segment:G'] };
    const runner = new EpisodeProductionRunner(f.service, f.stores, generation);
    return { ...f, runner, generation, h3, settingsKey, oldPrompt, newPrompt, write, request, dispatched };
}

for (const scenario of ['same-scene', 'distinct-scene', 'changed-legacy-archive']) test(`queued H3 projects late scene references: ${scenario}`, async t => {
    const f = queuedH3Fixture(t);
    const saved = f.stores.media.store(Buffer.from('same scene'), { name: 'scene.png', storageKey: 'image:saved', mimeType: 'image/png' });
    f.stores.projects.applyOperations('canvas', undefined, [
        { type: 'add_node', id: 'current-scene', nodeType: 'image', metadata: { storageKey: saved.storageKey } },
        { type: 'update_node', id: 'reference', metadata: { prompt: 'Generate the room', model: 'test-image' }, metadataDelete: ['storageKey'] },
        { type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: {
            taskMode: 'ref2va', mode: 'ref2va', prompt: 'Match <Picture 1> and <Picture 2>.',
            tailFrameContinuation: false,
            referenceBindings: [
                { id: 'saved', assetId: 'saved', storageKey: 'image:obsolete', sourceNodeId: 'current-scene' },
                { id: 'ready-later', assetId: 'ready-later', sourceNodeId: 'reference' },
            ].map(ref => ({ ...ref, role: 'scene', mediaType: 'image', label: 'Room', usage: 'reference', enabled: true, tags: [] })),
        } },
    ], { runtimeWrite: true });
    const start = f.generation.start.bind(f.generation);
    t.mock.method(f.generation, 'start', async (command: any, options: any) => {
        if (command.mode === 'image') {
            const asset = f.stores.media.store(Buffer.from(scenario === 'same-scene' ? 'same scene' : 'other view'),
                { name: 'fresh.png', storageKey: 'image:late', mimeType: 'image/png' });
            if (scenario === 'changed-legacy-archive') f.db.db.prepare("UPDATE media_files SET sha256=NULL WHERE storage_key=?").run(asset.storageKey);
            const task = f.stores.tasks.create(command.idempotencyKey, 'canvas-image', command, {});
            f.stores.tasks.update(task.id, { status: 'succeeded', result: { media: [{ storageKey: asset.storageKey, url: '/media/image:late' }] } });
            return { taskId: task.id };
        }
        // Change a legacy file only after the completed upstream task was resolved,
        // but before H3 planning would otherwise adopt the replacement bytes.
        if (scenario === 'changed-legacy-archive') fs.writeFileSync(f.stores.media.meta('image:late')!.filePath, 'different bytes');
        return start(command, options);
    });
    const batch = await f.service.startBatch('ep', { ...f.request, targets: ['segment:G', 'asset:R'] });
    assert.equal(batch.executionSnapshot?.targets.find(target => target.id === 'segment:G')?.dependencies[0].targetId, 'asset:R', JSON.stringify(batch.executionSnapshot?.blockedTargets));
    assert.deepEqual(batch.executionSnapshot?.project.canvasReferenceDigests, { 'image:saved': saved.sha256 });
    await f.runner.runBatch('ep', batch.runId);
    const finished = f.service.getBatch('ep', batch.runId)!;
    if (scenario === 'changed-legacy-archive') {
        assert.equal(finished.status, 'failed');
        assert.match(finished.error || '', /参考文件在提交前已变化：image:late/);
        assert.equal(f.dispatched.length, 0);
        return;
    }
    assert.equal(finished.status, 'succeeded', finished.error || '');
    assert.equal(f.dispatched.length, 1);
    assert.deepEqual(f.dispatched[0].references?.map(ref => ref.storageKey), scenario === 'same-scene'
        ? ['image:saved'] : ['image:saved', 'image:late']);
    if (scenario === 'same-scene') assert.match(f.dispatched[0].prompt, /Match <Picture 1> and <Picture 1>/);
});

for (const edit of ['none', 'prompt', 'model']) test(`queued H3 batch uses saved Clip and model at video dispatch, later edit=${edit}`, async t => {
    const changed = edit !== 'none';
    const f = queuedH3Fixture(t);
    const { settingsKey, oldPrompt, newPrompt, write, request, dispatched } = f;
    f.stores.settings.set(settingsKey, { selectedVideoModel: 'fixture::first', selectedVideoModelEnabled: true });
    const batch = await f.service.startBatch('ep', request);
    if (edit === 'prompt') write(newPrompt);
    if (edit === 'model') f.stores.settings.set(settingsKey, { selectedVideoModel: 'fixture::second', selectedVideoModelEnabled: true });
    await f.runner.runBatch('ep', batch.runId);
    const result = f.service.getBatch('ep', batch.runId)!;
    assert.equal(result.status, 'succeeded', result.error || '');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].model, 'fixture::first');
    assert.equal(dispatched[0].prompt, oldPrompt);
    assert.deepEqual(result.executionSnapshot, batch.executionSnapshot);
    const clip = (f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    assert.equal(clip.prompt, edit === 'prompt' ? newPrompt : oldPrompt);
    assert.equal(clip.inputOutdated, changed);
    assert.equal(clip.resultStorageKey, changed ? 'previous' : dispatched[0].clientTaskId);
    if (changed) assert.equal(clip.cacheFingerprint, 'previous-cache');
    assert.equal(clip.results.at(-1).storageKey, dispatched[0].clientTaskId);
    assert.equal(clip.results.at(-1).inputHash, batch.executionSnapshot!.targets[0].inputHash);
});

for (const source of ['global', 'builtin', 'clip', 'node', 'plugin', 'unknown']) test(`queued H3 model source=${source} stays independent of later system settings`, async t => {
    const f = queuedH3Fixture(t);
    const saved = { selectedVideoModel: 'fixture::explicit', selectedVideoModelEnabled: true };
    if (source === 'global') f.stores.settings.set('ai.config', { videoModel: 'fixture::first', unrelated: 'do-not-copy' });
    if (source === 'clip') f.stores.projects.applyOperations('canvas', undefined, [
        { type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: saved },
    ]);
    if (source === 'node') f.stores.projects.applyOperations('canvas', undefined, [
        { type: 'update_node', id: 'h3', metadata: saved },
    ]);
    if (source === 'plugin') f.stores.settings.set(f.settingsKey, saved);
    const batch = await f.service.startBatch('ep', f.request), snapshot = batch.executionSnapshot!;
    assert.doesNotMatch(JSON.stringify(snapshot), /do-not-copy/);
    if (source !== 'global' && source !== 'builtin') {
        // Older production snapshots have no per-target resolved model.
        delete snapshot.targets[0].command.model;
        f.db.db.prepare('UPDATE episode_production_batches SET execution_snapshot_json=? WHERE run_id=?').run(JSON.stringify(snapshot), batch.runId);
    }
    f.stores.settings.set('ai.config', { videoModel: 'fixture::second' });
    await f.runner.runBatch('ep', batch.runId);
    const result = f.service.getBatch('ep', batch.runId)!;
    assert.deepEqual(result.executionSnapshot, snapshot);
    if (source === 'unknown') {
        assert.equal(result.status, 'failed');
        assert.match(result.error || '', /旧批次.*视频模型/);
        assert.equal(f.dispatched.length, 0);
        assert.equal(f.stores.tasks.list().length, 0);
        return;
    }
    assert.equal(result.status, 'succeeded', result.error || '');
    const expected = source === 'global' ? 'fixture::first' : source === 'builtin' ? H3_DEFAULT_SELECTED_VIDEO_MODEL : 'fixture::explicit';
    assert.deepEqual(f.dispatched.map(item => item.model), [expected]);
    const clip = (f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    const stale = source === 'global' || source === 'builtin';
    assert.equal(clip.inputOutdated, stale);
    assert.equal(clip.resultStorageKey, stale ? 'previous' : f.dispatched[0].clientTaskId);
    assert.equal(clip.results.at(-1).inputHash, snapshot.targets[0].inputHash);
});

test('queued H3 resume and duplicate reuse the snapshot; explicit video retry keeps its model, a new batch follows current settings', async t => {
    const f = queuedH3Fixture(t);
    f.stores.settings.set('ai.config', { videoModel: 'fixture::first' });
    const batch = await f.service.startBatch('ep', f.request);
    const beforeControl=f.events.replay().cursor;
    const express=(await import("express")).default;
    const {registerDramaProductionRoutes}=await import("../server/drama-production-routes.js");
    const {once}=await import("node:events");
    const {execFile}=await import("node:child_process");
    const {promisify}=await import("node:util");
    const {fileURLToPath}=await import("node:url");
    const app=express();app.use(express.json());registerDramaProductionRoutes(app,f.service);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const invoke=async(action:string,runId=batch.runId)=>JSON.parse((await promisify(execFile)(process.execPath,[cli,"run",action,"--episode","ep","--run-id",runId],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:"http://127.0.0.1:"+(server.address() as any).port,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"}})).stdout);
    assert.equal((await invoke("pause")).run.status,"paused");
    assert.equal((await invoke("pause")).run.pauseRequested,false);
    assert.equal((await invoke("status")).run.runId,batch.runId);
    assert.ok(f.events.replay(beforeControl).events.some(event=>event.type==='drama-production.updated'&&event.entityId==='ep'&&(event.payload as any).runId===batch.runId&&(event.payload as any).status==='paused'));
    f.stores.settings.set('ai.config', { videoModel: 'fixture::second' });
    const duplicate = await f.service.startBatch('ep', f.request);
    assert.equal(duplicate.status, 'paused');
    assert.deepEqual(duplicate.executionSnapshot, batch.executionSnapshot);
    const beforeResume=f.events.replay().cursor;
    assert.equal((await invoke("resume")).run.status,"pending");
    assert.ok(f.events.replay(beforeResume).events.some(event=>event.type==='drama-production.updated'&&(event.payload as any).runId===batch.runId&&(event.payload as any).status==='pending'));
    await f.runner.runBatch('ep', batch.runId);
    await f.runner.runBatch('ep', batch.runId);
    const replay = await f.service.startBatch('ep', f.request);
    assert.equal(replay.status, 'succeeded', replay.error || '');
    assert.deepEqual(f.dispatched.map(item => item.model), ['fixture::first']);
    const original = f.stores.tasks.get(f.dispatched[0].clientTaskId!)!;
    const dispatcher = new CanvasVideoDispatcher(f.stores, {} as never, {} as never);
    t.mock.method(dispatcher, 'start', (input: CanvasVideoGenerationInput) => {
        const task = f.stores.tasks.create(input.clientTaskId!, 'canvas-video', input, input.params!);
        return { taskId: task.id, executor: 'fixture' };
    });
    const retry = dispatcher.retry(original);
    assert.notEqual(retry.id, original.id);
    assert.equal(retry.input.model, 'fixture::first');
    const next = await f.service.startBatch('ep', { ...f.request, runId: 'fresh', idempotencyKey: 'fresh', expectedRevision: f.service.get('ep').revision });
    await f.runner.runBatch('ep', next.runId);
    assert.equal(f.service.getBatch('ep', next.runId)!.status, 'succeeded');

    assert.deepEqual(f.dispatched.map(item => item.model), ['fixture::first', 'fixture::second']);
    assert.notEqual(f.dispatched[1].clientTaskId, original.id);
    assert.notEqual(next.executionSnapshot!.targets[0].inputHash, batch.executionSnapshot!.targets[0].inputHash);
});

test('queued H3 legacy batch with an existing task recovers without a new dispatch or reading the new default', async t => {
    const f = queuedH3Fixture(t);
    const batch = await f.service.startBatch('ep', f.request);
    await f.runner.runBatch('ep', batch.runId);
    const done = f.service.getBatch('ep', batch.runId)!;
    assert.equal(done.status, 'succeeded', done.error || '');
    delete done.executionSnapshot!.targets[0].command.model;
    // Reproduce a pre-upgrade batch interrupted after task success but before its final receipt.
    f.db.db.prepare("UPDATE episode_production_batches SET execution_snapshot_json=?, status='running' WHERE run_id=?")
        .run(JSON.stringify(done.executionSnapshot), batch.runId);
    f.stores.settings.set('ai.config', { videoModel: 'fixture::second' });
    await f.runner.runBatch('ep', batch.runId);
    const recovered = f.service.getBatch('ep', batch.runId)!;
    assert.equal(recovered.status, 'succeeded', recovered.error || '');
    assert.deepEqual(recovered.submitted, done.submitted);
    assert.deepEqual(f.dispatched.map(item => item.model), [H3_DEFAULT_SELECTED_VIDEO_MODEL]);
});

test('queued H3 preflight invalidates a stale system model without changing image-only plans', async t => {
    const f = queuedH3Fixture(t);
    f.stores.settings.set('ai.config', { videoModel: 'fixture::first' });
    const image = f.service.canvasExecution('ep', ['asset:A']);
    const preview = f.service.canvasExecution('ep', f.request.targets);
    f.stores.settings.set('ai.config', { videoModel: 'fixture::second' });
    assert.throws(() => f.service.startBatch('ep', { ...f.request, expectedPlanHash: preview.planHash }), /预检已过期/);
    assert.equal(f.service.canvasExecution('ep', ['asset:A']).planHash, image.planHash);
    assert.equal(f.service.listBatches('ep').length, 0);
    assert.equal(f.dispatched.length, 0);
});

test('edited image input keeps prior active media and archives old-input completion', t => {
    const f = fixture(t), hash = inputHash(effectiveTargetInput(f.project(), 'image'));
    const task = f.stores.tasks.create('image-task', 'canvas-image', { projectId: 'canvas', nodeId: 'image', params: { writeBackToTarget: true, canvasInputHash: hash } }, {});
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { prompt: 'New input', storageKey: 'ref', runtimeTaskId: task.id } }], { runtimeWrite: true });
    f.db.writeBackCanvasImageTask(task, { projectId: 'canvas', nodeId: 'image', prompt: 'My image prompt', model: 'test-image' }, [{ storageKey: 'old-result', url: '/old-result' }]);
    const node = (f.project().nodes as any[]).find(node => node.id === 'image');
    assert.equal(node.metadata.prompt, 'New input'); assert.equal(node.metadata.storageKey, 'ref');
    assert.equal(node.metadata.generatedImageHistory[0].storageKey, 'old-result'); assert.equal(node.metadata.inputOutdated, true);
});

test('batch executes saved inputs, continues an independent target after failure, and records exact tasks', async t => {
    const f = fixture(t), calls: any[] = [];
    const videoPath = path.join(f.directory, 'mock.mp4'); fs.writeFileSync(videoPath, 'mock-video');
    f.db.upsertMediaFile({ storageKey: 'mock-video', filePath: videoPath, mimeType: 'video/mp4', bytes: 10, width: 8, height: 8, durationMs: 5000, createdAt: new Date().toISOString() });
    const generation = { start: async (command: any) => {
        calls.push(command);
        const task = f.stores.tasks.create(command.idempotencyKey, command.operation === 'h3-run' ? 'canvas-h3-run' : 'canvas-image', command, {});
        f.stores.tasks.update(task.id, { status: command.mode === 'image' ? 'failed' : 'succeeded', error: command.mode === 'image' ? 'mock failure' : null, result: { media: command.mode === 'image' ? [] : [{ storageKey: 'mock-video' }] } });
        return { taskId: task.id };
    } } as unknown as CanvasGenerationService;
    f.service.startBatch('ep', { runId: 'run', idempotencyKey: 'run', expectedRevision: 0, targets: ['asset:A', 'segment:G'] });
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { prompt: 'Changed after start' } }]);
    await new EpisodeProductionRunner(f.service, f.stores, generation).runBatch('ep', 'run');
    assert.equal(calls.length, 2); assert.equal(calls[0].prompt, 'My image prompt');
    const batch = f.service.getBatch('ep', 'run')!;
    assert.equal(batch.status, 'failed');
    assert.equal(batch.submitted.find(item => item.id === 'asset:A')?.status, 'failed', batch.error || '');
    assert.equal(batch.submitted.find(item => item.id === 'segment:G')?.status, 'succeeded', batch.error || '');
});

test('automatic batch overlaps independent images and preserves a successful target when its peer fails', async t => {
    const f = fixture(t);
    const production = f.service.get('ep');
    production.draft.director!.assets.B = { nodeId: 'image-b', version: 'v1', status: 'planned' };
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(production.draft)));
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'add_node', id: 'image-b', nodeType: 'image', title: 'Image B', position: { x: 500, y: 0 }, width: 300, height: 220, metadata: { prompt: 'Independent image B', model: 'test-image' } }]);

    let activeStarts = 0, maxActiveStarts = 0;
    const generation = { start: async (command: any) => {
        activeStarts++; maxActiveStarts = Math.max(maxActiveStarts, activeStarts);
        await new Promise(resolve => setTimeout(resolve, 20));
        const task = f.stores.tasks.create(command.idempotencyKey, 'canvas-image', command, {});
        if (command.nodeId === 'image-b') {
            f.stores.tasks.update(task.id, { status: 'failed', error: 'mock failure' });
            activeStarts--;
            return { taskId: task.id };
        }
        const storageKey = `generated-${command.nodeId}`;
        const filePath = path.join(f.directory, `${command.nodeId}.png`);
        fs.writeFileSync(filePath, 'generated-image');
        f.db.upsertMediaFile({ storageKey, filePath, mimeType: 'image/png', bytes: 15, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        f.stores.tasks.update(task.id, { status: 'succeeded', outputs: [{ storageKey }], result: { media: [{ storageKey }] } });
        activeStarts--;
        return { taskId: task.id };
    } } as unknown as CanvasGenerationService;

    const batch = f.service.startBatch('ep', { runId: 'parallel-images', idempotencyKey: 'parallel-images', expectedRevision: 0, targets: ['asset:A', 'asset:B'] });
    await new EpisodeProductionRunner(f.service, f.stores, generation).runBatch('ep', batch.runId);
    const completed = f.service.getBatch('ep', batch.runId)!;
    assert.equal(maxActiveStarts, 2, 'independent ready images should be submitted without waiting for one another');
    assert.equal(completed.status, 'failed');
    assert.deepEqual(new Set(completed.submitted.map(item => item.id)), new Set(['asset:A', 'asset:B']));
    assert.equal(completed.submitted.find(item => item.id === 'asset:A')?.status, 'succeeded');
    assert.equal(completed.submitted.find(item => item.id === 'asset:B')?.status, 'failed');
    assert.equal(f.service.get('ep').draft.director!.assets.A.status, 'generated');
    assert.equal(f.service.get('ep').draft.director!.assets.B.status, 'planned');
});

test('production H3 work shares one process-wide lane across run owners', async t => {
    const f = fixture(t);
    const firstRunner: any = new EpisodeProductionRunner(f.service, f.stores, {} as CanvasGenerationService);
    const secondRunner: any = new EpisodeProductionRunner(f.service, f.stores, {} as CanvasGenerationService);
    let active = 0, maxActive = 0;
    const execute = (runner: any) => runner.withProductionH3Lane(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active--;
    });
    await Promise.all([execute(firstRunner), execute(secondRunner)]);
    assert.equal(maxActive, 1);
});

test('field adoption is read-only in preflight and applies only selected director fields', async t => {
    const f = fixture(t);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: {
        styleTemplateId: 'soft-light', productionClipProjection: { targetId: 'G', nextValues: { prompt: 'Director revision', styleTemplateId: 'modern-korean' }, fieldGroups: [['prompt'], ['styleTemplateId']] },
    } }], { runtimeWrite: true });
    const revision = Number(f.project().revision);
    const request = { operationId: 'adopt', expectedRevision: 0, ops: [{ type: 'adopt_director_fields', targetId: 'G', nodeId: 'h3', segmentId: 'clip', fields: ['prompt'], canvasRevision: revision }] };
    assert.equal((await f.service.preflight('ep', { action: 'edit', request })).valid, true);
    assert.equal(f.project().revision, revision);
    f.service.edit('ep', request);
    const segment = (f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    assert.equal(segment.prompt, 'Director revision'); assert.equal(segment.styleTemplateId, 'soft-light');
    assert.equal(f.service.edit('ep', request).replayed, true);
});

test('missing selected references bind once to exact upstream task media without optional review', async t => {
    const f = fixture(t);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'reference', metadata: { prompt: 'Upstream saved input', model: 'test-image' }, metadataDelete: ['storageKey'] }]);
    const calls: any[] = [];
    const generation = { start: async (command: any) => {
        calls.push(command);
        const task = f.stores.tasks.create(command.idempotencyKey, 'canvas-image', command, {});
        const output = { storageKey: 'ref', url: '/ref' };
        f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: command.nodeId, metadata: { storageKey: 'ref' } }], { runtimeWrite: true });
        f.stores.tasks.update(task.id, { status: 'succeeded', result: { media: [output] } });
        return { taskId: task.id };
    } } as unknown as CanvasGenerationService;
    const batch = f.service.startBatch('ep', { runId: 'dependency', idempotencyKey: 'dependency', expectedRevision: 0, targets: ['asset:A', 'asset:R'] });
    assert.equal(batch.executionSnapshot!.targets[0].dependencies[0].targetId, 'asset:R');
    await new EpisodeProductionRunner(f.service, f.stores, generation).runBatch('ep', batch.runId);
    const finished = f.service.getBatch('ep', batch.runId)!;
    assert.equal(finished.status, 'succeeded', finished.error || '');
    assert.deepEqual(calls.map(command => command.nodeId), ['reference', 'image']);
    assert.deepEqual(calls[1].references.map((ref: any) => ref.storageKey), ['ref']);
    const dependency = finished.executionSnapshot!.targets[0].dependencies[0];
    assert.equal(dependency.taskId, finished.submitted.find(item => item.id === 'asset:R')!.taskId);
    assert.throws(() => f.service.resolveCanvasDependency('ep', batch.runId, 'asset:A', 'reference', 'other-task', 'ref'), /无效/);
    assert.equal(f.service.get('ep').draft.director!.assets.R.status, 'generated');
});

test('editing a completed Clip marks its existing media as old input without replacing it', t => {
    const f = fixture(t);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { resultStorageKey: 'old-video' } }], { runtimeWrite: true });
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { prompt: h3Prompt('My next version') } }]);
    const segment = (f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    assert.equal(segment.inputOutdated, true); assert.equal(segment.resultStorageKey, 'old-video');
});


test('manual model, sampler and explicit null style override defaults without changing other parameters', t => {
    const f = fixture(t);
    f.stores.settings.set('plugin:minimax-h3:defaults:v1', { modelName: 'default-model', sampler: 'er_sde', styleTemplateId: 'soft-light', megapixels: 0.6 });
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { h3ParameterPolicy: 'defaults' } }]);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { modelName: 'my-model', sampler: 'euler', styleTemplateId: null } }]);
    const snapshot = f.service.canvasExecution('ep', ['segment:G']);
    const params = snapshot.targets[0].command.params!;
    assert.equal(params.modelName, 'my-model'); assert.equal(params.sampler, 'euler'); assert.equal(params.styleTemplateId, null); assert.equal(params.megapixels, 0.6);
});


test('generated image output continues without an approval step even under a legacy review policy', async t => {
    const f = fixture(t);
    f.data.settings.reviewPolicy = { mode: 'manual', shared: 'manual', scene: 'manual' };
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(f.data)));
    let calls = 0;
    const generation = { start: async (command: any) => {
        calls++;
        const task = f.stores.tasks.create(command.idempotencyKey, 'canvas-image', command, {});
        f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { storageKey: 'ref' } }], { runtimeWrite: true });
        f.stores.tasks.update(task.id, { status: 'succeeded', result: { media: [{ storageKey: 'ref' }] } });
        return { taskId: task.id };
    } } as unknown as CanvasGenerationService;
    f.service.startBatch('ep', { runId: 'review', idempotencyKey: 'review', expectedRevision: 0, targets: ['asset:A'] });
    const runner = new EpisodeProductionRunner(f.service, f.stores, generation);
    await runner.runBatch('ep', 'review');
    assert.equal(f.service.getBatch('ep', 'review')!.status, 'succeeded');
    assert.equal(f.service.get('ep').draft.director!.assets.A.status, 'generated');
    assert.equal(calls, 1);
});


test('H3 preflight ignores Backend provenance, task progress and unrelated changes, but detects real input changes', t => {
    const f = fixture(t), runner = new CanvasH3Runner(f.stores, f.events);
    const input = { projectId: 'canvas', nodeId: 'h3', segmentId: 'clip', params: { sampler: 'euler' } };
    const before = runner.preview(input);
    assert.equal(runner.preview({ ...input, params: { ...input.params, canvasInputHash: 'internal', canvasCallerHash: 'internal', canvasInputDefaults: {}, canvasProductionTarget: { owner: 'internal' } } }).planHash, before.planHash);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { status: 'loading', progress: 0.3 } }, { type: 'update_node', id: 'image', metadata: { prompt: 'Unrelated image edit' } }], { runtimeWrite: true });
    assert.equal(runner.preview(input).planHash, before.planHash);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { prompt: h3Prompt('Changed actual prose') } }]);
    assert.notEqual(runner.preview(input).planHash, before.planHash);
});

test('the actual native H3 generation entry accepts the preview hash after adding task provenance', async t => {
    const f = fixture(t), runner = new CanvasH3Runner(f.stores, f.events);
    t.mock.method(runner as any, 'execute', async () => {});
    const service = new GenerationService({} as never, f.stores, f.events, undefined, undefined, runner);
    service.observeProduction(f.observer);
    const input = { mode: 'video' as const, operation: 'h3-run' as const, projectId: 'canvas', nodeId: 'h3', segmentId: 'clip', params: { sampler: 'euler' } };
    const preview = service.previewH3(input);
    assert.equal(preview.ready, true, JSON.stringify(preview));
    const request = { ...input, expectedPlanHash: preview.planHash, idempotencyKey: 'native-preview-replay' };
    const task = await service.start(request);
    assert.equal(task.taskId, 'native-preview-replay');
    assert.ok(task.task);
    assert.equal((task.task.input.params as any).canvasCallerHash.length, 64);
    f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: 'h3', segmentId: 'clip', patch: { prompt: h3Prompt('After submission') } }]);
    assert.equal((await service.start(request)).taskId, task.taskId);
    assert.equal(f.stores.tasks.list().filter(task => task.kind === 'canvas-h3-run').length, 1);
});


test('restoring an image prompt to the director baseline clears current conflict without rewriting it', t => {
    const { db, service } = fixture(t);
    const baseline = 'Compiled style mother';
    db.applyCanvasProjectOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { prompt: 'A real manual edit', productionImageProjection: { fieldHashes: { prompt: inputHash(baseline) }, nextValues: { prompt: baseline }, conflicts: ['prompt'], manualFields: ['prompt'] } } }], { runtimeWrite: true });
    assert.deepEqual(service.canvasEditorialState('ep', ['A'])[0].directorChanges, ['prompt']);
    db.applyCanvasProjectOperations('canvas', undefined, [{ type: 'update_node', id: 'image', metadata: { prompt: baseline } }], { operationId: 'restore-prompt' });
    const before = db.getCanvasProject('canvas')!.revision;
    assert.deepEqual(service.canvasEditorialState('ep', ['A'])[0].directorChanges, []);
    assert.deepEqual(service.canvasEditorialState('ep', ['A'])[0].manualFields, []);
    assert.equal(db.getCanvasProject('canvas')!.revision, before);
});

test('native production observer keeps identical Clip input reusable across new scheduled task keys', async t => {
    const f = queuedH3Fixture(t);
    f.generation.observeProduction(f.observer);
    const command = { mode: 'video' as const, operation: 'h3-run' as const, projectId: 'canvas', nodeId: 'h3',
        segmentId: 'clip', segmentIds: ['clip'] };
    const wait = async (id: string) => {
        for (let i = 0; i < 200; i++) {
            const task = f.stores.tasks.get(id);
            if (task && ['succeeded', 'failed'].includes(task.status)) return task;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.fail('H3 parent did not settle');
    };
    const first = await f.generation.start({ ...command, skipCompleted: false, idempotencyKey: 'native-observer-original' });
    const submitted = await wait(first.taskId);
    assert.equal(submitted.status, 'succeeded', submitted.error || '');
    assert.ok((submitted.input.params as any)?.canvasProductionTarget, 'real observer must register the production target');
    assert.equal(f.dispatched.length, 1);
    const frozenSegment = (submitted.input.runPlan as any).project.nodes.find((node: any) => node.id === 'h3').metadata.segments[0];
    const activeSegment = () => (f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    for (const key of ['motionContextEnabled', 'tailFrameContinuation', 'videoContinuation']) {
        assert.equal(frozenSegment[key], undefined, 'the original task omitted the disabled switch');
        assert.equal(activeSegment()[key], false, 'native writeback materialized explicit false');
    }
    const second = await f.generation.start({ ...command, skipCompleted: true, idempotencyKey: 'native-observer-reuse' });
    const replay = await wait(second.taskId);
    assert.equal(replay.status, 'succeeded', replay.error || '');
    assert.notEqual((replay.input.params as any)?.canvasCallerHash, (submitted.input.params as any)?.canvasCallerHash);
    assert.equal(f.dispatched.length, 1, 'same semantic input must not call the video dispatcher again');
    assert.deepEqual(replay.result?.plans, [], 'strict skip must hold even with a different native observer receipt');
    const { H3ClipInputs } = await import('../canvas/h3-clip-inputs.js');
    const current = structuredClone(f.project());
    const edited = (current.nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    edited.tailFrameContinuation = true;
    const clips = new H3ClipInputs(f.stores, { project: current, defaults: new H3ClipInputs(f.stores).defaults() });
    const next = clips.cacheState({ projectId: 'canvas' }, { nodeId: 'h3', segmentId: 'clip', segmentIndex: 0 }, {}, new Map());
    assert.equal(next.matchingOutputFingerprint, activeSegment().cacheFingerprint, 'an outgoing tail reference does not change the source video');
    // Changing the actual incoming edge still changes the consumer's fingerprint.
    const previous = { ...edited, id:'prior', tailFrameContinuation:true, result:'/media/prior.mp4', resultStorageKey:'prior' };
    (current.nodes as any[]).find(node => node.id === 'h3').metadata.segments.unshift(previous);
    const consumer = new H3ClipInputs(f.stores, {project:current,defaults:clips.defaults()})
        .cacheState({projectId:'canvas'}, {nodeId:'h3',segmentId:'clip',segmentIndex:1}, {}, new Map());
    assert.notEqual(consumer.matchingOutputFingerprint,activeSegment().cacheFingerprint,'incoming tail changes must not reuse the old consumer');
});

test('native production writeback archives a candidate when the formal shot timing changes during generation', async t => {
    const f = queuedH3Fixture(t, ({ db, data }) => {
        // Simulate an independent formal draft edit with no physical canvas slot update.
        data.director!.source.shots[0].duration_frames = 144;
        db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(data)));
    });
    f.generation.observeProduction(f.observer);
    const task = await f.generation.start({ mode: 'video', operation: 'h3-run', projectId: 'canvas', nodeId: 'h3',
        segmentId: 'clip', idempotencyKey: 'native-timing-edit' });
    for (let i = 0; i < 200 && !['succeeded','failed'].includes(f.stores.tasks.get(task.taskId)!.status); i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(f.stores.tasks.get(task.taskId)!.status, 'succeeded');
    assert.equal(f.dispatched.length, 1);
    const segment = (f.project().nodes as any[]).find(node => node.id === 'h3').metadata.segments[0];
    assert.equal(segment.resultStorageKey, 'previous', 'keep the prior selection');
    assert.equal(segment.inputOutdated, true);
    assert.ok(segment.results.some((result: any) => result.taskId === f.dispatched[0].clientTaskId), 'preserve the actual archived candidate');
});

test('production preflight distinguishes partial and blocked without running write-side preparation', async t => {
    const f = fixture(t);
    const bind = t.mock.method(f.service, 'autoBindClipReferences', () => { throw Error('preview attempted binding'); });
    const push = t.mock.method(f.service, 'pushSharedAssetMetadata', () => { throw Error('preview attempted asset sync'); });
    fs.unlinkSync(path.join(f.directory, 'reference.png'));
    const request = { runId: 'run', idempotencyKey: 'run', expectedRevision: 0, targets: ['asset:A', 'segment:G'] };
    const preview = await f.service.preflight('ep', { action: 'generate', request });
    assert.deepEqual(preview.batch, { status: 'partial', readyCount: 1, blockedCount: 1, targetCount: 2 });
    assert.equal(preview.valid, false);
    assert.equal(preview.generationReady, false);
    assert.deepEqual(preview.readyTargets, ['segment:G']);
    assert.equal(preview.blockedTargets?.[0].targetId, 'asset:A');
    const blocked = await f.service.preflight('ep', { action: 'generate', request: { ...request, targets: ['asset:A'] } });
    assert.equal(blocked.batch?.status, 'blocked');
    assert.equal(bind.mock.callCount(), 0);
    assert.equal(push.mock.callCount(), 0);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("retired production batch cannot be paused or resumed", async t=>{
    const f=queuedH3Fixture(t);
    f.stores.settings.set('ai.config',{videoModel:'fixture::first'});
    const batch=await f.service.startBatch('ep',f.request);
    assert.equal(batch.status,'pending');
    f.service.pauseBatch('ep',batch.runId);
    f.service.retireBatch('ep',batch.runId,'fixture retirement');
    assert.throws(()=>f.service.pauseBatch('ep',batch.runId),/生产运行已结束/);
    assert.throws(()=>f.service.resumeBatch('ep',batch.runId),/不能继续/);
    assert.equal(f.service.getBatch('ep',batch.runId)?.status,'retired');
    assert.equal(f.dispatched.length,0);
});

test('execution-only selected CLI/HTTP batch persists exact authored target and performs no creative routing', async t => {
    const f = queuedH3Fixture(t);
    const { default: express } = await import("express");
    const { once } = await import("node:events");
    const { registerDramaProductionRoutes } = await import("../server/drama-production-routes.js");
    const { agentEpisodeHeld } = await import("./execution-only.js");
    const app=express(); app.use(express.json());
    const requests: string[] = []; let proof = false;
    app.get("/v1/models/:id",(req,res) => {
        requests.push(req.originalUrl);
        assert.equal(req.query.executionOnly,"1");
        res.json({id:req.params.id,capability:"video",media_inputs:{images:[],videos:[],audios:[]},...(proof?{execution_only:{allowed:true,textCalls:0}}:{})});
    });
    app.post("/v1/chat/completions",(_req,res)=>{requests.push("TEXT");res.status(500).end();});
    registerDramaProductionRoutes(app,f.service);
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const url="http://127.0.0.1:"+(server.address() as any).port;
    f.stores.settings.set("ai.config",{videoModel:"fixture::fixed",channels:[{id:"fixture",kind:"local",apiFormat:"openai",baseUrl:url,models:[{name:"fixed",capability:"video"}]}]});
    const request={...f.request,executionOnly:true,scope:"selected",inputBasis:"canvas"};
    const before=JSON.stringify(f.project());
    const submit=(input:unknown)=>fetch(url+"/drama/episodes/ep/production/runs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});
    const denied=await submit(request);
    assert.equal(denied.ok,false,JSON.stringify(await denied.json()));
    assert.equal(f.service.listBatches("ep").length,0);
    assert.equal(agentEpisodeHeld(f.db.db,"ep"), false);
    assert.equal(JSON.stringify(f.project()),before);
    proof=true;
    const accepted=await submit(request);
    assert.equal(accepted.ok,true,JSON.stringify(await accepted.clone().json()));
    const batch=f.service.getBatch("ep",request.runId)!;
    assert.deepEqual(batch.targets,["segment:G"]);
    assert.equal(batch.executionSnapshot?.targets[0].command.executionOnly,true);
    assert.equal(agentEpisodeHeld(f.db.db,"ep"),true);
    assert.equal(JSON.stringify(f.project()),before);
    await f.runner.runBatch("ep",request.runId);
    assert.equal(f.service.getBatch("ep",request.runId)?.status,"succeeded");
    assert.deepEqual(f.dispatched.map(row=>[row.executionOnly,row.prompt,row.model]),[[true,f.oldPrompt,"fixture::fixed"]]);
    const count=requests.length;
    const replay=await submit(request);
    assert.equal(replay.ok,true);
    assert.equal(requests.length,count,"receipt replay never probes or creates another task");
    assert.equal(f.dispatched.length,1);
    assert.equal(requests.includes("TEXT"),false);
});

/** Same batch: current production's formal boundary crosses two physical H3
 * nodes, including stale prior media. Use the real H3 runner and its receipts. */
function queuedTailBatchFixture(t: test.TestContext) {
    const f = queuedH3Fixture(t);
    const director = f.data.director!;
    const source = director.source as any;
    source.shots.push({ ...source.shots[0], id: 'S2', story_order: 1 }, { ...source.shots[0], id: 'S3', story_order: 2 });
    source.segments.push({ ...source.segments[0], id: 'G2', shot_ids: ['S2'] }, { ...source.segments[0], id: 'G3', shot_ids: ['S3'] });
    director.boundaries = [{ from: 'G', to: 'G2', tailFrame: true, motionContext: false, reason: 'continuous cut' }, { from: 'G2', to: 'G3', tailFrame: false, motionContext: false, reason: 'new shot' }];
    director.sourceHash = directorHash(source);
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(f.data)));
    const meta = (id: string, targetId: string) => ({ productionOwnerId: 'ep', productionOwnerKind: 'episode', segments: [{ id, taskMode: 't2v', prompt: h3Prompt(`A normal shot ${id}.`), duration: 5, aspectRatio: '16:9', sampler: 'euler', productionClipProjection: { targetId, sourceHash: director.sourceHash } }] });
    f.stores.projects.applyOperations('canvas', undefined, [
        { type: 'add_node', id: 'h3-2', nodeType: 'minimax-h3', metadata: meta('clip2', 'G2') },
        { type: 'add_node', id: 'h3-3', nodeType: 'minimax-h3', metadata: meta('clip3', 'G3') },
    ], { runtimeWrite: true });
    return f;
}

test('same-batch formal tail source is a pending dependency even if the consumer is listed first; an unselected missing predecessor is blocked', async t => {
    const f = queuedTailBatchFixture(t);
    const snapshot = f.service.canvasExecution('ep', ['segment:G2', 'segment:G3', 'segment:G']);
    assert.deepEqual(snapshot.targets.find(target => target.id === 'segment:G2')?.dependencies, [{ kind: 'continuation', targetId: 'segment:G', nodeId: 'h3', segmentId: 'clip' }]);
    assert.equal(snapshot.targets.length, 3, JSON.stringify(snapshot.blockedTargets));
    assert.equal(snapshot.targets.find(target => target.id === 'segment:G3')?.dependencies.length, 0);
    const standalone = f.service.canvasExecution('ep', ['segment:G2']);
    assert.ok(standalone.blockedTargets.find(target => target.code === 'H3_CONTINUITY_SOURCE_UNAVAILABLE'), JSON.stringify(standalone));
});

for (const scenario of ['success', 'failed', 'cancelled', 'missing-selection', 'wrong-clip-receipt', 'restart'] as const) test(`F17 hosted batch uses exact selected predecessor: ${scenario}`, async t => {
    const f = queuedTailBatchFixture(t);
    const calls: string[] = [];
    const start = async (command: any, options: any) => {
        calls.push(command.segmentId);
        const task = f.stores.tasks.create(command.idempotencyKey, 'canvas-h3-run', command, {});
        if (command.segmentId === 'clip' && (scenario === 'failed' || scenario === 'cancelled')) {
            f.stores.tasks.update(task.id, { status: scenario, error: 'predecessor did not complete' });
            return { taskId: task.id };
        }
        if (command.segmentId === 'clip2') {
            const prev = options.executionProject.nodes.find((node: any) => node.id === 'h3').metadata.segments[0];
            assert.equal(prev.resultStorageKey, 'video:clip');
            assert.equal(prev.status, 'success');
            assert.ok(options.executionProject.canvasReferenceDigests['video:clip']);
        }
        const output = f.stores.media.store(Buffer.from('accepted output ' + command.segmentId), { name: command.segmentId + '.mp4', storageKey: 'video:' + command.segmentId, mimeType: 'video/mp4' });
        const result = { storageKey: output.storageKey, url: f.stores.media.url(output) };
        const childTaskId = 'child:' + command.segmentId;
        if (!(command.segmentId === 'clip' && scenario === 'missing-selection')) {
            f.stores.projects.applyOperations('canvas', undefined, [{ type: 'update_h3_segment', nodeId: command.nodeId, segmentId: command.segmentId,
                patch: { status: 'success', result: result.url, resultStorageKey: result.storageKey, inputOutdated: false, generationLogId: 'log:' + command.segmentId,
                    results: [{ storageKey: result.storageKey, url: result.url, generationLogId: 'log:' + command.segmentId, taskId: childTaskId }] } }], { runtimeWrite: true });
        }
        f.stores.tasks.addEvent(task.id, 'clip_completed', { nodeId: command.nodeId, segmentId: command.segmentId === 'clip' && scenario === 'wrong-clip-receipt' ? 'different-clip' : command.segmentId,
            childTaskId, output: result, fingerprint: 'fixture-fingerprint' });
        f.stores.tasks.update(task.id, { status: 'succeeded', result: { media: [result] } });
        if (command.segmentId === 'clip' && scenario === 'restart') f.service.pauseBatch('ep', request.runId);
        return { taskId: task.id };
    };
    const request = { ...f.request, targets: ['segment:G2', 'segment:G', 'segment:G3'] };
    const generation = { start } as unknown as CanvasGenerationService;
    const batch = await f.service.startBatch('ep', request);
    await new EpisodeProductionRunner(f.service, f.stores, generation).runBatch('ep', batch.runId);
    if (scenario === 'restart') {
        assert.equal(f.service.getBatch('ep', batch.runId)!.status, 'paused');
        assert.equal(calls.filter(row => row === 'clip').length, 1);
        assert.ok(!calls.includes('clip2'));
        f.service.resumeBatch('ep', batch.runId);
        await new EpisodeProductionRunner(f.service, f.stores, generation).runBatch('ep', batch.runId);
    }
    const finished = f.service.getBatch('ep', batch.runId)!;
    const success = ['success', 'restart'].includes(scenario);
    assert.equal(finished.status, success ? 'succeeded' : 'failed', finished.error || '');
    assert.equal(calls.filter(row => row === 'clip').length, 1);
    assert.equal(calls.filter(row => row === 'clip2').length, success ? 1 : 0);
    assert.equal(calls.filter(row => row === 'clip3').length, 1, 'independent Clip must still run');
    if (success) {
        assert.ok(calls.indexOf('clip') < calls.indexOf('clip2'));
        assert.equal(finished.executionSnapshot?.targets.find(row => row.id === 'segment:G2')?.dependencies[0].storageKey, 'video:clip');
    }
});


test('F17 real canvas execution produces the exact newly selected prior video as a tail reference rather than a frozen empty or old take', async t => {
    const f = queuedTailBatchFixture(t);
    const tail = f.stores.media.store(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#113355' } }).png().toBuffer(), { name: 'fixture-tail.png', mimeType: 'image/png' });
    const captured: string[] = [];
    Object.assign(f.h3, { captureTailFrame: async (source: string) => { captured.push(source); return tail; } });
    const request = { ...f.request, targets: ['segment:G2', 'segment:G', 'segment:G3'] };
    const batch = await f.service.startBatch('ep', request);
    await f.runner.runBatch('ep', batch.runId);
    const finished = f.service.getBatch('ep', batch.runId)!;
    assert.equal(finished.status, 'succeeded', finished.error || '');
    assert.equal(f.dispatched.length, 3);
    const first = f.dispatched.find(row => (row.params!.canvasBinding as any).segmentId === 'clip')!;
    const second = f.dispatched.find(row => (row.params!.canvasBinding as any).segmentId === 'clip2')!;
    assert.ok(f.dispatched.indexOf(first) < f.dispatched.indexOf(second));
    const digest = finished.executionSnapshot!.targets.find(row => row.id === 'segment:G2')!.dependencies[0];
    assert.equal(digest.storageKey, first.clientTaskId);
    assert.ok(captured.includes(f.stores.media.meta(first.clientTaskId!)!.filePath));
    assert.deepEqual(second.references?.map(row => row.storageKey), [tail.storageKey]);
});

test('Studio manual saved-input HTTP preview and exact batch dispatch share the authoritative strict author mode', async t => {
    const f=fixture(t), runner=new CanvasH3Runner(f.stores,f.events);
    const {holdAgentEpisode}=await import('./execution-only.js');
    const {default:express}=await import('express');
    const {once}=await import('node:events');
    const {registerDramaPrerunRoutes}=await import('../server/drama-prerun-routes.js');
    const {studioSegmentQueueReader}=await import('../server/drama-production-routes.js');
    const {registerCanvasGenerationRoutes}=await import('../server/canvas-generation-routes.js');
    const app=express();app.use(express.json());
    f.stores.projects.applyOperations('canvas',undefined,[{type:'update_node',id:'h3',metadata:{generationMode:'video'},patch:{type:'minimax-h3:video'}}] as any,{runtimeWrite:true});
    const queries: string[]=[];
    const engine=express();engine.get('/v1/models/:model',(req,res)=>{
        queries.push(String(req.query.executionOnly||''));
        res.json({id:req.params.model,capability:'video',media_inputs:{images:['i1'],videos:[],audios:[]},execution_only:{allowed:true,textCalls:0}});
    });
    const engineServer=engine.listen(0,'127.0.0.1');await once(engineServer,'listening');
    t.after(()=>{engineServer.closeAllConnections();engineServer.close();});
    f.stores.settings.set('ai.config',{channels:[{id:'engine-local',kind:'api',baseUrl:`http://127.0.0.1:${(engineServer.address() as any).port}`}]});
    f.stores.projects.applyOperations('canvas',undefined,[{type:'update_h3_segment',nodeId:'h3',segmentId:'clip',patch:{
        prompt:h3Prompt('An authored film shot'),selectedVideoModel:'engine-local::H3 展开流',selectedVideoModelEnabled:true,
    }}]);
    const generation=new GenerationService({} as never,f.stores,f.events,undefined,undefined,runner);
    generation.observeProduction(new NativeProductionGeneration(f.db,f.stores,f.service,f.service,f.events,studioSegmentQueueReader(f.service).readPromptInputs));
    registerDramaPrerunRoutes(app,f.service);registerCanvasGenerationRoutes(app,generation);
    const server=app.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const base=`http://127.0.0.1:${(server.address() as any).port}`;
    const post=async(path:string,body:any)=>{const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:response.status,body:await response.json() as any};};
    const target={nodeId:'h3',segmentId:'clip'},targets=[target];
    const execution={skipCompleted:false,forceRegenerate:true,manualSavedInput:true};
    const command={mode:'video',operation:'h3-run',projectId:'canvas',...execution};
    const preview=()=>post('/drama/episodes/ep/prerun',{targets,execution});
    const unheld=await preview();
    assert.equal(unheld.body.ok,true,JSON.stringify(unheld.body));assert.equal(unheld.body.executionOnly,undefined);
    holdAgentEpisode(f.db.db,'ep');
    const held=await preview();
    assert.equal(held.body.ok,true,JSON.stringify(held.body));assert.equal(held.body.executionOnly,true);
    assert.notEqual(held.body.planHash,unheld.body.planHash);assert.ok(queries.includes('1'));
    const {manualSavedInput,...old}=command;
    const oldRequest=await post('/canvas/generation/batch',{command:{...old,expectedPlanHash:unheld.body.planHash},targets});
    assert.equal(oldRequest.status,400);assert.match(oldRequest.body.failures[0].error,/EXECUTION_ONLY_MODE_REQUIRED/);
    const stale=await post('/canvas/generation/batch',{command:{...command,expectedPlanHash:unheld.body.planHash},targets});
    assert.equal(stale.status,400);assert.equal(stale.body.failures[0].code,'STALE_H3_PREVIEW');
    // Native H3 single-run preview uses the same persisted authority.
    const {H3_EXECUTION_PREVIEW_PATH}=await import('@basketikun/canvas-agent/generation-api');
    const actualPreview=await post(H3_EXECUTION_PREVIEW_PATH,{...command,...target});
    assert.equal(actualPreview.body.ready,true,JSON.stringify(actualPreview.body));
    t.mock.method(runner as any,'execute',async()=>{});
    const admitted=await post('/canvas/generation/batch',{command:{...command,executionOnly:true,expectedPlanHash:held.body.planHash,idempotencyKey:'manual-strict-actual'},targets});
    assert.equal(admitted.status,201,JSON.stringify(admitted.body));
    const task=f.stores.tasks.get('manual-strict-actual')!;
    assert.equal(task.input.executionOnly,true);
    assert.deepEqual((task.input.runPlan as any).plans.map(({nodeId,segmentId}:any)=>({nodeId,segmentId})),targets);
});
