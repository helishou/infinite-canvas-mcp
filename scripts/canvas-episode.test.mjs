import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runEpisode } from './canvas-episode.mjs';

function context(overrides = {}) {
  const clips = overrides.clips || [{
    clipId: 'clip-a', nodeId: 'node-a', segmentId: 'physical-a', shotId: 'shot-a',
    prompt: 'Original prompt', duration: 4, shots: [{ id: 'shot-a' }], references: [{ storageKey: 'ref-a' }],
  }];
  return {
    episodeId: 'episode-a', projectId: 'project-a', productionRevision: 3, canvasRevision: 8,
    script: [], characters: [], scenes: [], dialogue: [], settings: {}, problems: [], clips,
    ...overrides,
  };
}

async function workspace(t, baseline = context()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-episode-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const api = async (route, body) => {
    calls.push({ route, body });
    if (route.includes('/context')) return { ok: true, context: baseline };
    throw new Error(`unexpected route ${route}`);
  };
  const checkout = await runEpisode(['checkout', 'episode-a', path.join(root, 'draft')], api);
  return { dir: checkout.dir, calls, api };
}

function writePrompt(dir, prompt, file = '001.md') {
  fs.writeFileSync(path.join(dir, file), prompt, 'utf8');
}

test('lost response replay reuses the exact operation after newer local edits and leaves those edits pending', async t => {
  const w = await workspace(t);
  writePrompt(w.dir, 'First requested edit');
  const firstBodies = [];
  const loseResponse = async (route, body) => {
    if (route.includes('/context')) return { ok: true, context: context() };
    firstBodies.push(body);
    throw new Error('connection lost after server commit');
  };
  await assert.rejects(runEpisode(['apply', w.dir, '--edit-only'], loseResponse), /connection lost/);
  assert.equal(fs.existsSync(path.join(w.dir, 'pending.json')), true);
  const savedTx = JSON.parse(fs.readFileSync(path.join(w.dir, 'pending.json'), 'utf8'));
  writePrompt(w.dir, 'Newer local edit while outcome was unknown');

  const replayBodies = [];
  const replay = async (route, body) => {
    replayBodies.push({ route, body });
    return { ok: true, operationId: body.operationId, count: body.ops.length, revision: 4, replayed: true };
  };
  const result = await runEpisode(['apply', w.dir, '--edit-only'], replay);
  assert.equal(replayBodies.length, 1, 'a pending transaction is replayed without a context read');
  assert.equal(replayBodies[0].route, '/drama/episodes/episode-a/production/ops?intent=edit_only');
  assert.deepEqual(replayBodies[0].body, firstBodies[0]);
  assert.equal(replayBodies[0].body.operationId, savedTx.operationId);
  assert.equal(replayBodies[0].body.ops[0].prompt, 'First requested edit');
  assert.equal(fs.existsSync(path.join(w.dir, 'pending.json')), false);
  assert.deepEqual(result.remaining, ['001.md']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.dir, 'context.json'), 'utf8')).context.clips[0].prompt, 'First requested edit');
  assert.equal(fs.readFileSync(path.join(w.dir, '001.md'), 'utf8'), 'Newer local edit while outcome was unknown');
});

test('unrelated production revision changes are rebased onto the latest read revision', async t => {
  const baseline = context({ clips: [
    context().clips[0], { ...context().clips[0], clipId: 'clip-b', nodeId: 'node-b', segmentId: 'physical-b', shotId: 'shot-b', prompt: 'Other prompt' },
  ] });
  const w = await workspace(t, baseline);
  writePrompt(w.dir, 'Edit only clip A', '001.md');
  const latest = context({ productionRevision: 19, canvasRevision: 12, clips: [
    { ...baseline.clips[0], prompt: 'Original prompt' },
  ], script: [{ id: 'new-unrelated-script-row' }] });
  const calls = [];
  const api = async (route, body) => {
    calls.push({ route, body });
    if (route.includes('/context')) return { ok: true, context: latest };
    return { ok: true, operationId: body.operationId, count: body.ops.length, revision: 20 };
  };
  const result = await runEpisode(['apply', w.dir, '--edit-only'], api);
  const write = calls.find(call => call.route.endsWith('/ops?intent=edit_only'));
  assert.ok(write);
  assert.equal(write.body.expectedRevision, 19);
  assert.equal(write.body.ops[0].canvasRevision, 12);
  assert.equal(result.changed, 1);
  assert.deepEqual(result.remaining, []);
});

test('changed clip dependencies are rejected before creating or submitting a transaction', async t => {
  const w = await workspace(t);
  writePrompt(w.dir, 'Local prompt change');
  const calls = [];
  const latest = context({ productionRevision: 4, clips: [{
    ...context().clips[0], references: [{ storageKey: 'replacement-ref' }],
  }] });
  const api = async (route, body) => {
    calls.push({ route, body });
    return { ok: true, context: latest };
  };
  await assert.rejects(runEpisode(['apply', w.dir, '--edit-only'], api), /正文或依赖已改变/);
  assert.equal(calls.length, 1);
    assert.ok(calls[0].route.includes('/context'));
  assert.equal(fs.existsSync(path.join(w.dir, 'pending.json')), false);
  assert.equal(fs.readFileSync(path.join(w.dir, '001.md'), 'utf8'), 'Local prompt change');
});

test('a deterministic validation rejection clears the pending receipt but preserves the local edit', async t => {
  const w = await workspace(t);
  writePrompt(w.dir, 'Rejected local edit');
  const api = async (route, body) => {
    if (route.includes('/context')) return { ok: true, context: context() };
    throw Object.assign(new Error('invalid prompt'), { status: 422, committed: false });
  };
  await assert.rejects(runEpisode(['apply', w.dir, '--edit-only'], api), /invalid prompt/);
  assert.equal(fs.existsSync(path.join(w.dir, 'pending.json')), false);
  assert.equal(fs.readFileSync(path.join(w.dir, '001.md'), 'utf8'), 'Rejected local edit');
});

test('pending data for another episode is refused without calling the API or deleting evidence', async t => {
  const w = await workspace(t);
  const pendingPath = path.join(w.dir, 'pending.json');
  fs.writeFileSync(pendingPath, JSON.stringify({
    episodeId: 'episode-other', operationId: 'operation-1', productionRevision: 1, canvasRevision: 1,
    updates: [{ clipId: 'clip-a', prompt: 'Do not submit' }],
  }), { flag: 'wx' });
  let requests = 0;
  await assert.rejects(runEpisode(['apply', w.dir, '--edit-only'], async () => { requests++; }), /不属于本分集/);
  assert.equal(requests, 0);
  assert.equal(fs.existsSync(pendingPath), true);
});

test('new workspaces write once using the authoritative per-Clip baseline',async t=>{
  const baseline=context({clips:[{...context().clips[0],promptBasis:'a'.repeat(64)}]});
  const w=await workspace(t,baseline);writePrompt(w.dir,'New text');
  const calls=[];
  const result=await runEpisode(['apply',w.dir,'--edit-only'],async(route,body)=>{
    calls.push({route,body});return {ok:true,operationId:body.operationId,count:body.ops.length,revision:4};
  });
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.ops[0].expectedPromptBasis,'a'.repeat(64));
  assert.equal(calls[0].body.ops[0].nodeId,'node-a');
  assert.equal(calls[0].body.ops[0].segmentId,'physical-a');
  assert.equal(calls[0].body.ops[0].canvasRevision,undefined);
  assert.equal(result.changed,1);
});
