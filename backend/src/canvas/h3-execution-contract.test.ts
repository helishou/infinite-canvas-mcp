import { normalizeInput } from "./h3-run-input.js";
import { h3VideoSettings, projectH3AuxiliaryReferences, selectH3References } from "./h3-video-request.js";
import { referencePromptEditPatch, REFERENCE_PROMPT_IDENTITY_ISSUE } from "@basketikun/canvas-agent/reference-contract";
import { projectH3Submission } from "./h3-child-submission.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendDatabase } from '../db.js';
import { createStores } from '../stores/index.js';
import { BackendEventBus } from '../events.js';
import { CanvasH3Runner } from './h3-runner.js';
import { resolveH3Runtime, estimateH3Dimensions, h3StoryboardIssues } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { assertH3WorkflowContract, compareH3MediaSpecification } from '@basketikun/media-engine/canvas/h3-execution-contract';
import { resolveNanFengWorkflowParams } from '@basketikun/media-engine/comfyui/bridge';

/** H3 只走「自选视频模型」：测试用假视频调度器代替真实的引擎渠道客户端。 */
function fakeVideoDispatcher(stores: ReturnType<typeof createStores>, behavior: (request: any, bind: any) => any = () => undefined) {
    return {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || `video-${Math.random().toString(16).slice(2, 8)}`);
            const existing = stores.tasks.get(id);
            const task = existing || stores.tasks.create(id, "canvas-video", { model: request?.model }, request?.params || {});
            bind?.(task);
            void behavior(request, task);
            return { taskId: task.id };
        },
        generationSettings() { return {}; },
        resume() { /* 无需恢复 */ },
        cancel() { /* 无需取消 */ },
    };
}

function fixture(t: test.TestContext, manualClip: Record<string, unknown> = {}) {
    const db = new BackendDatabase(':memory:');
    t.after(() => db.close());
    const stores = createStores(db);
    stores.projects.create({ id: 'p', nodes: [{ id: 'n', type: 'minimax-h3', metadata: { sampler: 'res_multistep', segments: [{ id: 'a', mode: 't2v', prompt: '完整对白和动作', aspectRatio: '9:16', h3ParameterPolicy: 'defaults', ...manualClip }, { id: 'b', mode: 't2v', prompt: '下一段', aspectRatio: '9:16', h3ParameterPolicy: 'defaults' }] } }], connections: [] });
    stores.settings.set('plugin:minimax-h3:defaults:v1', { sampler: 'er_sde', megapixels: 0.6, loraSlots: [{ name: 'turbo', strength: 0.75, enabled: true }] });
    return { db, stores, runner: new CanvasH3Runner(stores, new BackendEventBus(), fakeVideoDispatcher(stores) as never) };
}

test('defaults policy ignores stale generation overrides but preserves planned aspect, duration and boundaries', () => {
    const resolved = resolveH3Runtime({ h3ParameterPolicy: 'defaults', aspectRatio: '9:16', duration: 7.5, sampler: 'res_multistep', latentUpscaleEnabled: false, motionContextEnabled: false, styleTemplateId: 'modern-korean' }, {}, { megapixels: 0.4 }, { aspectRatio: '16:9', megapixels: 0.6, sampler: 'er_sde', latentUpscaleEnabled: true, loraSlots: [{ name: 'turbo', enabled: true, strength: 0.75 }], styleTemplateId: 'soft-light' });
    assert.equal(resolved.params.aspectRatio, '9:16');
    assert.equal(resolved.params.duration, 7.5);
    assert.equal(resolved.params.motionContextEnabled, false);
    assert.equal(resolved.params.latentUpscaleEnabled, true);
    assert.equal(resolved.params.sampler, 'er_sde');
    assert.equal(resolved.sources.sampler, 'defaults');
    assert.equal(resolved.params.styleTemplateId, 'modern-korean');
    assert.equal(resolved.sources.styleTemplateId, 'clip');
    const cleared = resolveH3Runtime({ styleTemplateId: null }, {}, {}, { styleTemplateId: 'soft-light' });
    assert.equal(cleared.params.styleTemplateId, null);
    assert.equal(cleared.sources.styleTemplateId, 'clip');
    assert.equal(resolveH3Runtime({ sampler: 'euler' }, {}, {}, { sampler: 'er_sde' }).params.sampler, 'euler');
});

test('preview is read-only; draft revision and defaults changes invalidate its submission identity', t => {
    const { stores, runner } = fixture(t);
    const input = { projectId: 'p', nodeId: 'n', segmentId: 'a', skipCompleted: false };
    const before = JSON.stringify({ project: stores.projects.get('p'), tasks: stores.tasks.list() });
    const preview = runner.preview(input);
    assert.equal(preview.ready, true);
    assert.equal(preview.clips[0].effectiveRuntime.sampler, 'er_sde');
    assert.equal(runner.preview({ ...input, mode: 'video', operation: 'h3-run', idempotencyKey: 'transport-only' } as any).planHash, preview.planHash);
    assert.equal(JSON.stringify({ project: stores.projects.get('p'), tasks: stores.tasks.list() }), before);
    stores.settings.set('plugin:minimax-h3:defaults:v1', { sampler: 'euler', megapixels: 0.6 });
    assert.throws(() => runner.start({ ...input, expectedPlanHash: preview.planHash }), /预检已过期/);
    const next = runner.preview(input);
    stores.projects.applyOperations('p', undefined, [{ type: 'update_h3_segment', nodeId: 'n', segmentId: 'a', patch: { prompt: '另一个窗口编辑' } }]);
    assert.throws(() => runner.start({ ...input, expectedPlanHash: next.planHash }), /预检已过期/);
    assert.equal(stores.tasks.list().length, 0);
});

test('a hidden aspect override is rejected instead of being written back over the Clip', t => {
    const { stores, runner } = fixture(t);
    stores.projects.getH3ProductionRequirements = () => ({ ownerId: 'ep', revision: 1, version: 1, videoAspectRatio: '9:16', clips: [] });
    const input = { projectId: 'p', nodeId: 'n', segmentId: 'a', params: { aspectRatio: '16:9' } };
    const preview = runner.preview(input);
    assert.equal(preview.ready, false);
    assert.ok(preview.diagnostics.some(issue => issue.code === 'H3_UI_PARAMETER_MISMATCH' && /aspectRatio/.test(issue.message)));
    assert.throws(() => runner.start(input), /必须与 Clip 保存值一致/);
    assert.equal(((stores.projects.get('p')!.nodes as any[])[0].metadata.segments[0]).aspectRatio, '9:16');
    assert.equal(stores.tasks.list().length, 0);
});

test('an out-of-range enabled LoRA is rejected rather than silently clamped in a production run', t => {
    const { stores, runner } = fixture(t);
    assert.throws(() => runner.start({ projectId: 'p', nodeId: 'n', segmentId: 'a', params: { loraSlots: [{ name: 'turbo', strength: 11, enabled: true }] } }), /拒绝静默夹紧/);
    assert.equal(stores.tasks.list().length, 0);
});

test('manual formal Clip prose generates from the saved input without republishing', t => {
    const { stores, runner } = fixture(t, { directorEngine: 'acheng', directorSourceHash: 'published-source', prompt: '我自己修改的对白、动作与运镜。' });
    const project = stores.projects.get('p')!;
    const segment = (project.nodes as any[])[0].metadata.segments[0];
    stores.projects.getH3ProductionRequirements = () => ({ ownerId: 'ep', revision: 1, version: 1, clips: [{ nodeId: 'n', segmentId: 'a', sourceHash: 'published-source', promptContentHash: 'original-prose-hash', storyboardRequired: true, shots: [{ id: 'published-shot', duration: 5 }], literalDialogues: [{ blockId: 'line', speaker: '张伟', text: '我想重新开始。' }] }] });
    const input = { projectId: 'p', nodeId: 'n', segmentId: 'a' };
    const before = JSON.stringify(project);
    const preview = runner.preview(input);
    assert.equal(preview.ready, true);
    assert.deepEqual(preview.diagnostics, []);
    assert.equal(JSON.stringify(project), before);
    assert.equal(stores.tasks.list().length, 0);
    // Inspect the frozen submission without invoking a media provider.
    t.mock.method(runner as any, 'execute', async () => {});
    const task = runner.start({ ...input, expectedPlanHash: preview.planHash }, 'manual-formal-run');
    const saved = (task.input.runPlan as any).project.nodes[0].metadata.segments[0];
    assert.equal(saved.prompt, segment.prompt);
    assert.equal(saved.directorSourceHash, 'published-source');
    assert.equal(stores.tasks.list().length, 1);
    assert.equal(runner.start({ ...input, expectedPlanHash: preview.planHash }, task.id).id, task.id);
});

test('manual storyboard edits still reject dangling current reference bindings', t => {
    const { stores, runner } = fixture(t);
    stores.projects.applyOperations('p', undefined, [{ type: 'update_h3_segment', nodeId: 'n', segmentId: 'a', patch: { duration: 5, storyboardShots: [{ id: 'manual-shot', referenceBindingId: 'missing-frame', duration: 5 }] } }]);
    assert.ok(runner.preview({ projectId: 'p', nodeId: 'n', segmentId: 'a' }).diagnostics.some(issue => issue.code === 'STORYBOARD_MISMATCH'));
    assert.throws(() => runner.start({ projectId: 'p', nodeId: 'n', segmentId: 'a' }), /storyboard 绑定/);
    assert.equal(stores.tasks.list().length, 0);
});

test('every canvas submission rejects hidden parameter overrides and accepts saved UI edits', t => {
    for (const manualClip of [{}, { directorEngine: 'acheng' }]) {
        const { stores, runner } = fixture(t, manualClip);
        const input = { projectId: 'p', nodeId: 'n', segmentId: 'a', skipCompleted: false };
        // 自选模型执行链下，采样器/LoRA/潜空间放大这些 H3 原生参数不再参与执行，
        // 真正还会改变画面的参数（时长/模式/自选模型）仍要与 Clip 保存值一致。
        for (const params of [{ duration: 3 }, { mode: 'i2v' }, { selectedVideoModel: 'engine-local::别的模型' }]) {
            const preview = runner.preview({ ...input, params });
            assert.equal(preview.ready, false, JSON.stringify(params));
            assert.ok(preview.diagnostics.some(issue => issue.code === 'H3_UI_PARAMETER_MISMATCH'), JSON.stringify(params));
            assert.throws(() => runner.start({ ...input, params }), /必须与 Clip 保存值一致/);
        }
        assert.equal(stores.tasks.list().length, 0);
        assert.throws(() => runner.start({ projectId: 'p', nodeId: 'n', runFromCurrent: true, skipCompleted: false, params: { duration: 3 } }), /必须与 Clip 保存值一致/);
        assert.throws(() => runner.startFrozen({ projectId: 'p', nodeId: 'n', runFromCurrent: true, skipCompleted: false, params: { duration: 3 } }, 'frozen-hidden-override', stores.projects.get('p')!, stores.settings.get('plugin:minimax-h3:defaults:v1') as Record<string, unknown>), /必须与 Clip 保存值一致/);
        // The rejected submissions must not have written the override back onto the Clip.
        assert.equal(((stores.projects.get('p')!.nodes as any[])[0].metadata.segments[0]).megapixels, undefined);
        stores.projects.applyOperations('p', undefined, [{ type: 'update_h3_segment', nodeId: 'n', segmentId: 'a', patch: { megapixels: 0.8, videoSteps: 12, sampler: 'euler' } }]);
        const saved = runner.preview(input);
        assert.equal(saved.ready, true);
        assert.equal(saved.clips[0].effectiveRuntime.megapixels, 0.8);
        assert.equal(saved.clips[0].effectiveRuntime.steps, 12);
        assert.equal(saved.clips[0].effectiveRuntime.sampler, 'euler');
        assert.equal(runner.preview({ ...input, params: { megapixels: 0.8, steps: 12, sampler: 'euler' } }).ready, true);
        t.mock.method(runner as any, 'execute', async () => {});
        const task = runner.start(input, 'saved-ui-run');
        const frozen = (task.input.runPlan as any).project.nodes[0].metadata.segments[0];
        assert.equal(frozen.megapixels, 0.8);
        assert.equal(frozen.videoSteps, 12);
        assert.equal(frozen.sampler, 'euler');
    }
});

test('distinct shot IDs may reuse one frame; dangling, reordered and shortened tracks fail', () => {
    const segment = { duration: 5, referenceBindings: [{ id: 'frame', role: 'storyboard', enabled: true }], storyboardShots: [{ id: 'one', referenceBindingId: 'frame', duration: 2 }, { id: 'two', referenceBindingId: 'frame', duration: 3 }] };
    const expected = [{ id: 'one', duration: 2 }, { id: 'two', duration: 3 }];
    assert.deepEqual(h3StoryboardIssues(segment, expected), []);
    assert.ok(h3StoryboardIssues({ ...segment, storyboardShots: segment.storyboardShots.toReversed() }, expected).length);
    assert.ok(h3StoryboardIssues({ ...segment, referenceBindings: [] }, expected).length);
    assert.ok(h3StoryboardIssues({ ...segment, storyboardShots: [segment.storyboardShots[0]] }, expected).length);
});

test('a workflow that changes LoRAs, VAE or orientation is refused before provider submission', () => {
    const expected = { modelName: 'H3/model.safetensors', textEncoder: 'te', videoVae: 'vae', audioVae: 'audio', aspectRatio: '9:16', megapixels: 0.6, sampler: 'er_sde', scheduler: 'simple', latentUpscaleEnabled: false, loraSlots: [{ name: 'turbo', strength: 0.75, enabled: true }] };
    const inputs = { 模型: 'H3\\model.safetensors', 文本编码器: 'te', 视频VAE: 'vae', 音频VAE: 'audio', 画面比例: '9:16 (Portrait)', 百万像素: 0.6, 采样器: 'er_sde', 调度器: 'simple', 启用H3潜空间放大二采: false, 启用LoRA: true, LoRA1: 'turbo', LoRA1强度: 0.75, LoRA1启用: true };
    const graph = (patch: Record<string, unknown>) => ({ native: { class_type: 'NanFengH3MultiReferenceGeneratorV15', inputs: { ...inputs, ...patch } } });
    assert.doesNotThrow(() => assertH3WorkflowContract(graph({}), expected));
    for (const patch of [{ 画面比例: '16:9' }, { 视频VAE: 'other' }, { LoRA1启用: false }]) assert.throws(() => assertH3WorkflowContract(graph(patch), expected), /偏离冻结参数/);
});

test('first-pass and second-pass measured dimensions are checked separately; landscape stays rejected', () => {
    const params = { aspectRatio: '9:16', megapixels: 0.6, latentUpscaleEnabled: true, latentUpscaleMegapixels: 1.2, latentUpscaleAlign: 2 };
    const first = estimateH3Dimensions(params)!;
    const final = estimateH3Dimensions(params, true)!;
    assert.equal(compareH3MediaSpecification(first, { ...params, latentConfirmationPhase: 'first' }).status, 'passed');
    assert.equal(compareH3MediaSpecification(final, params).status, 'passed');
    assert.equal(compareH3MediaSpecification(first, params).status, 'mismatch');
    assert.equal(compareH3MediaSpecification({ width: 864, height: 480 }, params).status, 'mismatch');
});

test('one grid step of deviation is a specification mismatch, not a rounding tolerance', () => {
    // 9:16 的 0.98MP 与 1MP 只差一个 32px 网格步长（768×1344 / 768×1376），
    // 少算一档高曾是「> grid」容差吞掉的真实分歧。
    const params = { aspectRatio: '9:16', megapixels: 0.98, latentUpscaleAlign: 2 };
    assert.equal(compareH3MediaSpecification({ width: 768, height: 1344 }, params).status, 'passed');
    assert.equal(compareH3MediaSpecification({ width: 768, height: 1376 }, params).status, 'mismatch');
    assert.equal(compareH3MediaSpecification({ width: 768, height: 1360 }, params).status, 'mismatch');
    assert.equal(compareH3MediaSpecification({ width: 768, height: 1376 }, { ...params, megapixels: 1 }).status, 'passed');
    // 像素域后处理合法改变尺寸时不判定尺寸不符。
    assert.equal(compareH3MediaSpecification({ width: 1152, height: 2016 }, { ...params, rtxEnabled: true }).status, 'passed');
    assert.equal(compareH3MediaSpecification({ width: 1152, height: 2016 }, { ...params, dlssUpscaleMode: '视频超分' }).status, 'passed');
});

test('展开流合同沿释放屏障核对名字，并且仍然能抓到真实偏差', async () => {
    const { buildExpandedNanFengV10Workflow } = await import('@basketikun/media-engine/comfyui/bridge');
    const expected = {
        modelName: 'H3/model.safetensors', textEncoder: 'te.safetensors', videoVae: 'H3/video.safetensors', audioVae: 'audio.safetensors',
        aspectRatio: '16:9', megapixels: 0.4, sampler: 'er_sde', scheduler: 'simple', latentUpscaleEnabled: false,
        loraSlots: [{ name: 'turbo', strength: 0.75, enabled: true }],
    };
    const build = (params: Record<string, unknown> = {}) => buildExpandedNanFengV10Workflow(
        { prompt: 'a shot', references: ['ref.png'] },
        { mode: 'ref2va', seed: 1, ...expected, ...params },
        async (file: string) => file, 'http://comfy.test', new AbortController().signal,
    );
    const graph = await build();
    // 名字是连过来的，不是字面量：契约必须沿这条链路核对，否则每次默认提交都会被误判。
    assert.equal(typeof graph.nf_model.inputs.unet_name[0], 'string');
    assert.equal(typeof graph.nf_clip.inputs.clip_name[0], 'string');
    assert.equal(typeof graph.nf_video_vae.inputs.vae_name[0], 'string');
    assert.doesNotThrow(() => assertH3WorkflowContract(graph, expected));
    // 真偏差仍然必须被拦下。
    const wrongModel = await build({ modelName: 'H3/other.safetensors' });
    const wrongEncoder = await build({ textEncoder: 'other.safetensors' });
    const wrongVideoVae = await build({ videoVae: 'H3/other.safetensors' });
    const wrongAudioVae = await build({ audioVae: 'other.safetensors' });
    const wrongLora = await build({ loraSlots: [{ name: 'turbo', strength: 0.5, enabled: true }] });
    assert.throws(() => assertH3WorkflowContract({ ...graph, nf_start: { class_type: graph.nf_start.class_type, inputs: { ...graph.nf_start.inputs, unet_name: 'H3/other.safetensors' } } }, expected), /modelName/);
    assert.doesNotThrow(() => assertH3WorkflowContract(wrongModel, { ...expected, modelName: 'H3/other.safetensors' }));
    assert.throws(() => assertH3WorkflowContract(wrongModel, expected), /modelName/);
    assert.throws(() => assertH3WorkflowContract(wrongEncoder, expected), /textEncoder/);
    assert.throws(() => assertH3WorkflowContract(wrongVideoVae, expected), /videoVae/);
    assert.throws(() => assertH3WorkflowContract(wrongAudioVae, expected), /audioVae/);
    assert.throws(() => assertH3WorkflowContract(wrongLora, expected), /loraSlots/);
    const withoutFrame = { ...graph }; delete withoutFrame.nf_ref_condition;
    assert.throws(() => assertH3WorkflowContract(withoutFrame, expected), /frame dimensions/);
    // 南风 ER 采样器取代 KSamplerSelect，采样器一致性照旧要核。
    const er = await build({ sampler: '南风采样器', erSolverType: 'ER-SDE' });
    assert.doesNotThrow(() => assertH3WorkflowContract(er, { ...expected, sampler: '南风采样器' }));
    assert.throws(() => assertH3WorkflowContract(er, expected), /sampler/);
    // TRT 视频 VAE 整体取代普通 VAELoader：核对引擎选择，而不是 vae 文件名。
    const trt = await build({ trtVideoVaeEnabled: true, trtDecoderEngine: 'dec.engine', trtEncoderEngine: 'enc.engine' });
    assert.doesNotThrow(() => assertH3WorkflowContract(trt, { ...expected, trtVideoVaeEnabled: true, trtDecoderEngine: 'dec.engine', trtEncoderEngine: 'enc.engine' }));
    assert.throws(() => assertH3WorkflowContract(trt, expected), /videoVae/);
    assert.throws(() => assertH3WorkflowContract(trt, { ...expected, trtVideoVaeEnabled: true, trtDecoderEngine: 'other.engine', trtEncoderEngine: 'enc.engine' }), /videoVae/);
});

test('wrong-specification media is preserved in history without replacing the old active result', t => {
    const { db, stores } = fixture(t);
    stores.projects.applyOperations('p', undefined, [{ type: 'update_h3_segment', nodeId: 'n', segmentId: 'a', patch: { result: 'old.mp4', resultStorageKey: 'old', runtimeTaskId: 'child' } }], { runtimeWrite: true });
    const child = stores.tasks.create('child', 'comfyui:minimax-h3', {}, {});
    const failed = stores.tasks.update(child.id, { status: 'failed', result: { media: [{ storageKey: 'wrong', url: '/media/wrong', mimeType: 'video/mp4' }], specification: { status: 'mismatch' } }, error: 'wrong orientation' });
    stores.projects.writeBackH3Task(failed, { projectId: 'p', nodeId: 'n', segmentId: 'a' }, { storageKey: 'wrong', url: '/media/wrong', mimeType: 'video/mp4' });
    const segment = (db.getCanvasProject('p')!.nodes as any[])[0].metadata.segments[0];
    assert.equal(segment.resultStorageKey, 'old');
    assert.ok(segment.results.some((item: any) => item.storageKey === 'wrong'));
});

test('unavailable VAE and enabled LoRA fail capability resolution instead of selecting another or disabling it', async t => {
    const choices = { 模型: [['model']], 文本编码器: [['te']], 视频VAE: [['vae']], 音频VAE: [['audio']], LoRA1: [['turbo']] };
    t.mock.method(globalThis, 'fetch', async (url: unknown) => new Response(JSON.stringify(String(url).includes('UNETLoader') ? { UNETLoader: { input: { required: { unet_name: [['model']] } } } } : { NanFengH3MultiReferenceGeneratorV15: { input: { required: choices } } }), { status: 200 }));
    const params = { h3ExecutionContract: {}, modelName: 'model', textEncoder: 'te', videoVae: 'vae', audioVae: 'audio', loraSlots: [{ name: 'turbo', strength: 0.75, enabled: true }] };
    assert.equal((await resolveNanFengWorkflowParams('http://mock', params, new AbortController().signal)).videoVae, 'vae');
    await assert.rejects(resolveNanFengWorkflowParams('http://mock', { ...params, videoVae: 'missing' }, new AbortController().signal), /所选 视频VAE 不可用/);
    await assert.rejects(resolveNanFengWorkflowParams('http://mock', { ...params, loraSlots: [{ name: 'missing', enabled: true }] }, new AbortController().signal), /LoRA 不可用/);
});

test('a frozen batch keeps its default snapshot after a settings update; a specification failure does not block the next Clip', async t => {
    const { stores } = fixture(t);
    const submitted: Record<string, unknown>[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const dispatcher = fakeVideoDispatcher(stores, async (request: any, child: any) => {
        submitted.push((request?.params ?? {}) as Record<string, unknown>);
        await gate;
        stores.tasks.update(child.id, { status: 'failed', error: 'wrong orientation', result: { media: [{ url: '/media/wrong', storageKey: 'wrong', mimeType: 'video/mp4' }], specification: { status: 'mismatch' } } });
    });
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher as never);
    const parent = runner.start({ projectId: 'p', nodeId: 'n', runFromCurrent: true, skipCompleted: false });
    for (let i = 0; i < 50 && submitted.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
    stores.settings.set('plugin:minimax-h3:defaults:v1', { sampler: 'euler' });
    // 原生采样器不再进入执行请求；冻结快照仍要保留当时的默认值
    assert.equal(((stores.tasks.get(parent.id)!.input.runPlan as any).defaults.sampler), 'er_sde');
    assert.equal((stores.tasks.get(parent.id)!.input.runPlan as any).defaults.sampler, 'er_sde');
    release();
    for (let i = 0; i < 300 && stores.tasks.get(parent.id)!.status !== 'failed'; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(stores.tasks.get(parent.id)!.status, 'failed');
    assert.equal(stores.tasks.get(parent.id)!.result!.phase, 'complete_with_specification_mismatches');
    assert.equal(submitted.length, 2);
    assert.equal(stores.tasks.get(parent.id)!.result!.media instanceof Array, true);
    assert.equal(stores.tasks.get(parent.id)!.result!.specificationMismatches.length, 2);
    const projectSegments = (stores.projects.get('p')!.nodes as any[])[0].metadata.segments;
    assert.equal(projectSegments[0].status, 'error');
    assert.equal(projectSegments[1].status, 'error');
});

// 原生 H3 的潜空间续写链已移除（H3 只走自选视频模型，Clip 之间不再继承潜变量），
// 相关断言随能力一起删除。

test("自选视频模型忽略保存的 H3 续写与二采开关，也不进入潜空间连续组", t => {
    const { stores, runner } = fixture(t);
    stores.projects.applyOperations("p", undefined, [
        // 上一段仍是开启续写的原生 H3；当前 Clip 已切换为自选视频模型。
        { type: "update_h3_segment", nodeId: "n", segmentId: "a", patch: { motionContextEnabled: true } },
        { type: "update_h3_segment", nodeId: "n", segmentId: "b", patch: { selectedVideoModelEnabled: true, selectedVideoModel: "YZ", motionContextEnabled: true, latentUpscaleEnabled: true, latentUpscaleConfirmationMode: true, faceRefineEnabled: true, confirmationMode: true } },
    ]);
    const preview = runner.preview({ projectId: "p", nodeId: "n", segmentId: "b" });
    assert.equal(preview.ready, true);
    assert.deepEqual(preview.diagnostics.map(issue => issue.code), []);
    const clip = preview.clips[0];
    assert.equal(clip.effectiveRuntime.motionContextEnabled, false);
    assert.equal(clip.effectiveRuntime.latentUpscaleEnabled, false);
    assert.equal(clip.effectiveRuntime.faceRefineEnabled, false);
    // 保存值保持不变，切回原生 H3 时仍按原设置执行。
    assert.equal(clip.savedRuntime.motionContextEnabled, true);
    const plans = new H3RunPlanner(stores).plansFor({ projectId: "p", nodeId: "n", segmentId: "b" });
    assert.deepEqual(plans, [{ nodeId: "n", segmentId: "b", segmentIndex: 1 }]);
    assert.equal(stores.tasks.list().length, 0);
});

test('确认阶段的展开流合同：快照承载的字段不再误报，sigma 真偏差依旧拦得住', async () => {
    const { buildExpandedNanFengV10Workflow, splitH3Confirmation } = await import('@basketikun/media-engine/comfyui/bridge');
    const sigma = '0.9, 0.85, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0';
    const expected = {
        modelName: 'H3/model.safetensors', textEncoder: 'te.safetensors', videoVae: 'H3/video.safetensors', audioVae: 'audio.safetensors',
        aspectRatio: '16:9', megapixels: 0.4, sampler: 'er_sde', scheduler: 'simple', loraSlots: [],
        latentUpscaleEnabled: true, latentUpscaleModel: 'h3_upscaler_lms_v0.1.safetensors', latentUpscaleMegapixels: 1,
        h3FullSigma: sigma, h3FirstSteps: 6, h3SecondSteps: 4,
    };
    const checkpoint = 'd'.repeat(64);
    const build = () => buildExpandedNanFengV10Workflow(
        { prompt: 'a shot', references: ['ref.png'] },
        { mode: 'ref2va', seed: 1, ...expected, latentUpscaleAlign: 2 },
        async (file: string) => file, 'http://comfy.test', new AbortController().signal,
    );
    const first = splitH3Confirmation(await build(), 'first', checkpoint);
    const second = splitH3Confirmation(await build(), 'second', checkpoint);
    // 一采：编码器与帧尺寸节点都还在，sigma 边界钉在 SplitSigmas.step = h3FirstSteps。
    assert.doesNotThrow(() => assertH3WorkflowContract(first, { ...expected, latentConfirmationPhase: 'first' }));
    // 二采：条件张量/编码器/帧尺寸来自快照，图里没有它们属正常，不能判成偏离。
    assert.doesNotThrow(() => assertH3WorkflowContract(second, { ...expected, latentConfirmationPhase: 'second' }));
    // 真偏差仍需拦下：首段步数、sigma 序列、模型、放大器。
    assert.throws(() => assertH3WorkflowContract(first, { ...expected, latentConfirmationPhase: 'first', h3FirstSteps: 7 }), /h3FirstSteps/);
    assert.throws(() => assertH3WorkflowContract(first, { ...expected, latentConfirmationPhase: 'first', h3FullSigma: '0.9, 0.1, 0' }), /h3FullSigma/);
    assert.throws(() => assertH3WorkflowContract(second, { ...expected, latentConfirmationPhase: 'second', modelName: 'H3/other.safetensors' }), /modelName/);
    assert.throws(() => assertH3WorkflowContract(second, { ...expected, latentConfirmationPhase: 'second', latentUpscaleModel: 'other.safetensors' }), /latentUpscale/);
    assert.throws(() => assertH3WorkflowContract(second, { ...expected, latentConfirmationPhase: 'second', sampler: 'euler' }), /sampler/);
});

test('媒体核验拿不到 ffprobe 时记为 unverified，不能把已产出的成片判成失败', async () => {
    const { inspectH3Result } = await import('@basketikun/media-engine/canvas/h3-execution-contract');
    // 文件不存在 / 探测工具缺失，都属于「无法核验」而不是「规格不符」。
    const media = { meta: () => ({ filePath: '/nonexistent/does-not-exist.mp4' }) } as never;
    const result = await inspectH3Result({ media: [{ storageKey: 'video:x', mimeType: 'video/mp4' }] }, { h3ExecutionContract: {} }, media);
    const specification = (result as { specification?: { status?: string; issues?: string[] } }).specification;
    assert.equal(specification?.status, 'unverified');
    assert.ok(specification?.issues?.length, '必须保留原因，便于排查是工具缺失还是文件不可读');
    // 产物本身不能被丢掉：这是「已生成但未核验」，下游仍要能拿到视频。
    assert.deepEqual((result as { media?: unknown[] }).media, [{ storageKey: 'video:x', mimeType: 'video/mp4' }]);
});

test('预检与提交必须用同一份选择：forceRegenerate 的 planHash 现在可以直接提交', t => {
    const { stores, runner } = fixture(t);
    const input = { projectId: 'p', nodeId: 'n', segmentId: 'a' };
    const plain = runner.preview(input);
    const forced = runner.preview({ ...input, forceRegenerate: true });
    // 计划身份要区分「强制重跑」和「可复用缓存」，否则强制请求会被静默降级成缓存复用。
    assert.notEqual(forced.planHash, plain.planHash);
    // 目标集仍参与哈希：换一个 Clip 预检必须换一个身份。
    assert.notEqual(runner.preview({ ...input, segmentId: 'b' }).planHash, plain.planHash);
    // 选择不一致仍然必须被拦下——这才是预检真正要保护的语义。
    assert.throws(() => runner.start({ ...input, expectedPlanHash: forced.planHash }), /预检已过期/);
    t.mock.method(runner as any, 'execute', async () => {});
    // h3_run_clip 现在会把 runFromCurrent / skipCompleted / forceRegenerate 一起转发；
    // 旧版工具没有这些入参，forceRegenerate 的预检哈希永远提交不上（STALE_H3_PREVIEW）。
    const task = runner.start({ ...input, forceRegenerate: true, expectedPlanHash: forced.planHash }, 'force-preview-run');
    assert.equal(stores.tasks.get(task.id)!.status, 'queued');
});

test("Shot-derived timing flows from the persisted draft through preview, freeze and submission", async t => {
    const { stores, db, runner } = fixture(t, {
        productionClipProjection: { targetId: 'C5' }, sourceShotId: 'old-clip-member', duration: 4,
        storyboardShots: [{ id: 'removed', duration: 4 }], storyboardModeEnabled: true, referenceBindings: [],
        selectedVideoModel: 'engine-local::movie',
    });
    const source = { fps_num: 24, fps_den: 1, shots: [{ id: 'x', duration_frames: 96 }, { id: 'y', duration_frames: 96 }],
        segments: [{ id: 'C5', shot_ids: ['y', 'x'], duration: 12 }] };
    const save = () => db.db.prepare("INSERT OR REPLACE INTO canvas_productions(project_id, revision, draft_json, updated_at) VALUES(?,1,?,?)")
        .run('p', JSON.stringify({ director: { source } }), new Date().toISOString());
    const input = { projectId: 'p', nodeId: 'n', segmentId: 'a' };
    const beforeSource = runner.preview(input);
    assert.equal(beforeSource.ready, false);
    assert.ok(beforeSource.diagnostics.some(issue => issue.code === "CLIP_TIMING_MISSING"));
    save();
    const preview = runner.preview(input);
    assert.equal(preview.ready, true);
    assert.equal(preview.clips[0].effectiveRuntime.duration, 8);
    assert.equal((stores.projects.get('p')!.nodes as any)[0].metadata.segments[0].duration, 4, 'read-only');
    const planner = new H3RunPlanner(stores);
    const frozen = planner.prepare(normalizeInput({ ...input, expectedPlanHash: preview.planHash }), () => {}).runPlan;
    assert.equal((frozen.project.nodes[0].metadata as any).segments[0].duration, 8);
    assert.deepEqual((frozen.project.nodes[0].metadata as any).segments[0].storyboardShots.map((s: any) => [s.id, s.duration]), [['y', 4], ['x', 4]]);
    assert.equal(frozen.plans[0].numbering?.duration, 8);
    const requests: any[] = [];
    const submitting = new CanvasH3Runner(stores, new BackendEventBus(), fakeVideoDispatcher(stores, (request, child) => {
        requests.push(request);
        stores.tasks.update(child.id, { status: 'failed', error: 'fixture: stop at dispatcher' });
    }) as never);
    const task = submitting.start({ ...input, expectedPlanHash: submitting.preview(input).planHash }, "derived-duration");
    for (let i = 0; i < 300 && stores.tasks.get(task.id)?.status !== 'failed'; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(stores.tasks.get(task.id)?.status, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].sourceClipTiming, true);
    assert.equal(requests[0].seconds, "8");
    assert.equal(requests[0].params.duration, 8);
    source.shots[0].duration_frames = 72;
    save();
    assert.throws(() => planner.prepare(normalizeInput({ ...input, expectedPlanHash: preview.planHash }), () => {}), /预检已过期/);
    assert.equal((frozen.project.nodes[0].metadata as any).segments[0].duration, 8, 'frozen requests never follow subsequent edits');
    stores.settings.set("ai.config", { videoModel: "engine-local::movie", channels: [{ id: "engine-local", models: [{ name: "movie", capability: "video", maxVideoSeconds: 6 }] }] });
    assert.ok(runner.preview(input).diagnostics.some(issue => issue.code === "CLIP_DURATION_UNSUPPORTED"));
    source.shots.pop();
    save();
    assert.ok(runner.preview(input).diagnostics.some(issue => issue.code === "CLIP_TIMING_MISSING"));
    assert.equal(runner.preview({ ...input, segmentId: 'b' }).ready, true, 'standalone neighbor remains runnable');
});

test("frozen formal Clip rejects 4 seconds against 8 numbered seconds without defaulting", () => {
    const segment = { id: "C5", productionClipProjection: { targetId: "C5" }, duration: 4 };
    assert.throws(() => h3VideoSettings(segment as never, {}, {}, "t2v", 8), /CLIP_TIMING_MISMATCH/);
    assert.throws(() => h3VideoSettings({ ...segment, duration: 0 } as never, {}, { duration: 8 }, "t2v"), /CLIP_TIMING_MISMATCH/);
    assert.equal(h3VideoSettings({ id: "standalone", duration: 4 } as never, {}, { duration: 6 }, "t2v").seconds, "6");
});

test("identical physical Clip IDs on different H3 nodes retain separate source timings and blockers", t => {
    const { db, stores, runner } = fixture(t);
    const segments = (targetId?: string) => [{ id: "same", mode: "t2v", prompt: "完整对白和动作", duration: 11,
        ...(targetId ? { productionClipProjection: { targetId } } : {}) }];
    stores.projects.create({ id: "dupes", connections: [], nodes: ["a", "b", "missing", "manual"].map(id =>
        ({ id, type: "minimax-h3", metadata: { segments: segments(id === "manual" ? undefined : id) } })) });
    const source = { shots: [{ id: "s1", duration_frames: 120 }, { id: "s2", duration_frames: 192 }],
        segments: [{ id: "a", shot_ids: ["s1"] }, { id: "b", shot_ids: ["s2"] }, { id: "missing", shot_ids: ["gone"] }] };
    db.db.prepare("INSERT INTO canvas_productions(project_id, revision, draft_json, updated_at) VALUES(?,1,?,?)")
        .run("dupes", JSON.stringify({ director: { source } }), new Date().toISOString());
    const inputs = { projectId: "dupes", nodeIds: ["a", "b", "missing", "manual"], segmentId: "same", skipCompleted: false };
    const result = runner.preview(inputs);
    assert.deepEqual(result.diagnostics.filter(d => d.code === "CLIP_TIMING_MISSING").map(d => d.nodeId), ["missing"]);
    const durations = Object.fromEntries(result.clips.map(clip => [clip.nodeId, clip.effectiveRuntime.duration]));
    assert.deepEqual(durations, { a: 5, b: 8, missing: 11, manual: 11 });
    const frozen = new H3RunPlanner(stores).prepare(normalizeInput(inputs), () => {}).runPlan;
    assert.deepEqual(frozen.plans.map(p => p.nodeId).sort(), ["a", "b", "manual"]);
    const rows = Object.fromEntries(frozen.project.nodes.map(node => [node.id, (node.metadata as any).segments[0]]));
    assert.deepEqual([rows.a.storyboardShots[0].id, rows.b.storyboardShots[0].id, rows.manual.storyboardShots], ["s1", "s2", undefined]);
});

test("batch preflight counts unique Clips, distinguishes mixed results and does not create tasks", t => {
    const { stores, runner } = fixture(t, { productionClipProjection: { targetId: 'missing' }, storyboardModeEnabled: true });
    const input = { projectId: 'p', nodeId: 'n', runFromCurrent: true, skipCompleted: false };
    const mixed = runner.preview(input);
    assert.deepEqual(mixed.batch, { status: 'partial', readyCount: 1, blockedCount: 1, targetCount: 2 });
    assert.equal(mixed.ready, false);
    assert.deepEqual(mixed.readyTargets, [{ nodeId: 'n', segmentId: 'b' }]);
    assert.deepEqual(runner.preview({ ...input, runFromCurrent: false, segmentId: 'a' }).batch, { status: 'blocked', readyCount: 0, blockedCount: 1, targetCount: 1 });
    assert.equal(runner.preview({ ...input, segmentId: 'b' }).ready, true);
    const frozen = new H3RunPlanner(stores).prepare(normalizeInput({ ...input, expectedPlanHash: mixed.planHash }), () => {}).runPlan;
    assert.deepEqual(frozen.plans.map(plan => plan.segmentId), ['b']);
    assert.equal(stores.tasks.list().length, 0);
});

test("H3 audio cap never silently drops a cited sample or sends a stale Audio ordinal", t => {
    const refs = ["a", "b"].map(id => ({ id, assetId: id, label: "<Audio " + (id === "a" ? 1 : 2) + ">",
        mediaType: "audio", role: "audio_reference", storageKey: "audio:" + id, enabled: true }));
    const config = { videoModel: "engine::speech", channels: [{ id: "engine", models: [{ name: "speech", capability: "video", maxAudios: 1 }] }] };
    const saved = { id: "a", taskMode: "ref2va", prompt: "Use <Audio 2> for speech.", referenceBindings: refs };
    const { stores, runner } = fixture(t, saved);
    stores.settings.set("ai.config", config);
    const request = { projectId: "p", nodeId: "n", segmentId: "a" };
    assert.ok(runner.preview(request).diagnostics.some(issue => issue.code === "H3_AUDIO_REFERENCE_CONFLICT"));
    assert.throws(() => runner.start(request), /Audio 2/);
    assert.equal(stores.tasks.list().length, 0);
    const project = stores.projects.get("p")!;
    const params = { taskMode: "ref2va", selectedVideoModel: "engine::speech" };
    const good = { ...saved, prompt: "Use <Audio 1>. <d>Say <Audio 2></d>" };
    const projected = projectH3Submission({ project, segment: good, defaults: {}, sceneDigest: () => undefined }, params, config);
    assert.deepEqual(projected.selected.audioRefs.map(ref => [ref.id, ref.token]), [["a", "<Audio 1>"]]);
    assert.equal(projected.promptFor(0), good.prompt);
});

test("voice policy reorders surviving Audio citations by binding, not by shared archive; unsupported video citations block", () => {
    const one = { id: "voice1", groupId: "g1", type: "audio", token: "<Audio 1>", label: "<Audio 1> A", storageKey: "audio:shared" };
    const two = { id: "voice2", groupId: "g2", type: "audio", token: "<Audio 2>", label: "<Audio 2> B", storageKey: "audio:shared" };
    const video = { id: "clip", type: "video", token: "<Video 1>", label: "<Video 1>", storageKey: "video:clip" };
    const all = [one, two, video];
    const selection = selectH3References({ audioReferenceMode: "auto", autoVoiceGroupIds: ["g2"] }, all, "ref2va", "engine::x", {});
    const text = "B uses <Audio 2> over <Video 1>. <d>Literal <Audio 2> and <Video 1></d>";
    const result = projectH3AuxiliaryReferences(all, selection, text);
    assert.deepEqual(result.audioRefs.map(ref => [ref.id, ref.token, ref.label]), [["voice2", "<Audio 1>", "<Audio 1> B"]]);
    assert.equal(result.prompt, "B uses <Audio 1> over <Video 1>. <d>Literal <Audio 2> and <Video 1></d>");
    assert.throws(() => projectH3AuxiliaryReferences(all, selection, "A uses <Audio 1>"), /Audio 1/);
    const noVideo = selectH3References({}, all, "i2v", "engine::x", {});
    assert.throws(() => projectH3AuxiliaryReferences(all, noVideo, "Use <Video 1>"), /Video 1/);
});

test("a legacy queued projection refuses to change an accepted auxiliary ordinal", () => {
    const refs = ["a", "b"].map((id, i) => ({ id, assetId: id, label: `<Audio ${i + 1}>`, role: "audio_reference",
        mediaType: "audio", storageKey: `audio:${id}`, enabled: true,
    }));
    // Non-group audio cap still blocks cited missing samples in old queues.
    const segment = { taskMode: "ref2va", prompt: "Use <Audio 2>.", referenceBindings: refs };
    const config = { channels: [{ id: "engine", models: [{ name: "speech", capability: "video", maxAudios: 1 }] }] };
    assert.throws(() => projectH3Submission({ project: {}, segment, defaults: {}, sceneDigest: () => undefined, legacyAuxiliaryReferences: true },
        { taskMode: "ref2va", selectedVideoModel: "engine::speech" }, config), /Audio 2/);
    const valid = projectH3Submission({ project: {}, segment: { ...segment, prompt: "Use <Audio 1>." }, defaults: {}, sceneDigest: () => undefined, legacyAuxiliaryReferences: true },
        { taskMode: "ref2va", selectedVideoModel: "engine::speech" }, config);
    assert.equal(valid.promptFor(0), "Use <Audio 1>.");
});

test("unresolved saved citation blocks preview, fresh/frozen run and child submit before creating tasks", t => {
    const rows = ["panel-a", "panel-b", "actor-a", "actor-b"].map(id => ({
        id, assetId: id, storageKey: "image:" + id, label: id, mediaType: "image",
        role: id.startsWith("panel") ? "storyboard" : "character_identity", enabled: true,
    }));
    const old = { id: "a", taskMode: "ref2va", storyboardCompositeEnabled: true,
        prompt: "[Shot 1] <Picture 1>\n[Shot 2] <Picture 2>\nCamera follows <Picture 3>.",
        referenceBindings: rows, referenceOrder: rows.map(row => row.id) };
    const next = { ...old, referenceBindings: rows.filter(row => row.id !== "actor-a"), referenceOrder: ["panel-a", "panel-b", "actor-b"] };
    const saved = { ...next, ...referencePromptEditPatch({}, old, next) };
    const { stores, runner } = fixture(t, saved);
    const project = stores.projects.get("p")!;
    const input = { projectId: "p", nodeId: "n", segmentId: "a" };
    assert.ok(runner.preview(input).diagnostics.some(issue => issue.code === REFERENCE_PROMPT_IDENTITY_ISSUE));
    assert.throws(() => runner.start(input), /<Picture 3>.*actor-a/);
    assert.throws(() => runner.startFrozen(input, "frozen-cues", project, {}), /<Picture 3>.*actor-a/);
    assert.throws(() => projectH3Submission({ project, segment: saved, defaults: {}, sceneDigest: () => undefined },
        { taskMode: "ref2va" }, {}), (error: any) => error.issues?.some((issue: any) => issue.code === REFERENCE_PROMPT_IDENTITY_ISSUE));
    assert.equal(stores.tasks.list().length, 0);
});

test("legacy overlength formal Clip is blocked even with unknown or permissive model capabilities", t=>{
    const {db,stores,runner}=fixture(t,{productionClipProjection:{targetId:"C5"},duration:5,selectedVideoModel:"engine-local::movie"});
    const source={fps_num:24,fps_den:1,shots:[{id:"x",duration_frames:552}],segments:[{id:"C5",shot_ids:["x"]}]};
    db.db.prepare("INSERT OR REPLACE INTO canvas_productions(project_id, revision, draft_json, updated_at) VALUES(?,1,?,?)").run("p",JSON.stringify({director:{source}}),new Date().toISOString());
    for(const maxVideoSeconds of [undefined,60]){
        stores.settings.set("ai.config",{videoModel:"engine-local::movie",channels:[{id:"engine-local",models:[{name:"movie",capability:"video",maxVideoSeconds}]}]});
        const result=runner.preview({projectId:"p",nodeId:"n",segmentId:"a"});
        assert.equal(result.ready,false);
        assert.ok(result.diagnostics.some(x=>x.code==="CLIP_DURATION_UNSUPPORTED"&&x.message.includes("15")));
    }
    assert.throws(()=>h3VideoSettings({id:"C5",productionClipProjection:{targetId:"C5"},duration:23} as never,{},{}, "t2v",23),/CLIP_DURATION_UNSUPPORTED/);
    assert.equal(h3VideoSettings({id:"C5",productionClipProjection:{targetId:"C5"},duration:15} as never,{},{}, "t2v",15).seconds,"15");
    assert.equal(h3VideoSettings({id:"standalone",duration:23} as never,{},{}, "t2v").seconds,"23");
});
