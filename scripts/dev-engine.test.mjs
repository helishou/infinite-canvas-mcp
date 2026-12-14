import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startEngineWatch } from './dev-engine.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 子进程替身：kill 立即回一个 exit，让重启流程无需真起引擎。 */
function fakeChild() {
    const child = new EventEmitter();
    child.kill = () => { child.emit('exit', 0); return true; };
    return child;
}

test('源码变化触发重建与重启；在途任务时推迟，空闲后补上', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-engine-watch-'));
    const dir = path.join(tmp, 'src');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, 'export const a = 1;');

    let builds = 0;
    let spawns = 0;
    let busy = false;
    const controller = startEngineWatch({
        directories: [dir],
        build: () => { builds += 1; },
        spawnChild: () => { spawns += 1; return fakeChild(); },
        isBusy: async () => busy,
        log: () => {},
        debounceMs: 30,
        retryMs: 20,
    });
    try {
        await sleep(60);
        assert.equal(spawns, 1, '启动时先拉起一次子进程');
        assert.equal(builds, 0);

        busy = true;
        fs.writeFileSync(file, 'export const a = 2;');
        await sleep(120);
        assert.equal(builds, 0, '有在途任务不重建，避免打断正在生成的任务');

        busy = false;
        await sleep(120);
        assert.equal(builds, 1, '空闲后重建 dist');
        assert.equal(spawns, 2, '重建后重启子进程加载新 dist');
    } finally {
        controller.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('测试文件变化不触发重建', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-engine-watch-'));
    const dir = path.join(tmp, 'src');
    fs.mkdirSync(dir);

    let builds = 0;
    const controller = startEngineWatch({
        directories: [dir],
        build: () => { builds += 1; },
        spawnChild: () => fakeChild(),
        isBusy: async () => false,
        log: () => {},
        debounceMs: 30,
    });
    try {
        fs.writeFileSync(path.join(dir, 'a.test.ts'), 'test');
        await sleep(100);
        assert.equal(builds, 0);
    } finally {
        controller.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
