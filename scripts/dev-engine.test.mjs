import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { startEngineWatch } from './dev-engine.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 子进程替身：kill 立即回一个 exit，让重启流程无需真起引擎。 */
function fakeChild() {
    const child = new EventEmitter();
    child.kill = () => { child.emit('exit', 0); return true; };
    return child;
}

// 向真实的 watcher 注入文件事件与时钟，精确控制网络回执和防抖、重试的先后。
function watchFixture(t, options) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let change;
    t.mock.method(fs, 'watch', (_dir, _options, listener) => {
        change = () => listener('change', 'engine.ts');
        return { close() {} };
    });
    const actions = [];
    const controller = startEngineWatch({
        directories: ['src'],
        debounceMs: 10,
        retryMs: 100,
        build: () => actions.push('build'),
        spawnChild: () => { actions.push('start'); return fakeChild(); },
        log: () => {},
        ...options,
    });
    t.after(() => controller.stop());
    async function tick(ms) {
        t.mock.timers.tick(ms);
        await new Promise((resolve) => setImmediate(resolve));
    }
    return { change, tick, actions, stop: controller.stop };
}

test('任务查询未返回时继续保存，只合并重建一次', async (t) => {
    const first = Promise.withResolvers();
    let checks = 0;
    const watch = watchFixture(t, { isBusy: () => ++checks === 1 ? first.promise : false });
    watch.change();
    await watch.tick(10);
    watch.change();
    await watch.tick(10);
    assert.equal(checks, 1);
    first.resolve(false);
    await watch.tick(0);
    assert.deepEqual(watch.actions, ['start', 'build', 'start']);
});

test('新保存替代等待空闲的定时器，旧回调不会再重启一次', async (t) => {
    let busy = true;
    const watch = watchFixture(t, { isBusy: () => busy });
    watch.change();
    await watch.tick(10);
    busy = false;
    watch.change();
    await watch.tick(10);
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start', 'build', 'start']);
});

test('停止监听后忽略未返回的空闲检查', async (t) => {
    const check = Promise.withResolvers();
    const watch = watchFixture(t, { isBusy: () => check.promise });
    watch.change();
    await watch.tick(10);
    watch.stop();
    check.resolve(false);
    await watch.tick(0);
    assert.deepEqual(watch.actions, ['start']);
});

// Feed the real HTTP probe deterministic responses without opening sockets.
function mockTaskHttp(t, respond) {
    t.mock.method(http, 'get', (options, onResponse) => {
        const request = new EventEmitter();
        Promise.resolve().then(() => respond(options)).then((response) => {
            const stream = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
            stream.statusCode = response.status;
            onResponse(stream);
        }).catch(error => request.emit('error', error));
        return request;
    });
}

for (const [label, primary, fallback, expected] of [
    ['部署令牌优先', 'fixture-primary', 'fixture-legacy', 'Bearer fixture-primary'],
    ['兼容旧环境变量', undefined, 'fixture-legacy', 'Bearer fixture-legacy'],
    ['明确空令牌时不回退', '', 'fixture-legacy', null],
    ['未设置令牌时保持兼容', undefined, undefined, null],
]) {
    test(`空闲检查仅将令牌作为本机请求头：${label}`, async (t) => {
        for (const [key, value] of [['COMFYUI2API_TOKEN', primary], ['MEDIA_ENGINE_TOKEN', fallback]]) {
            const previous = process.env[key];
            const set = (next) => { if (next === undefined) delete process.env[key]; else process.env[key] = next; };
            set(value);
            t.after(() => set(previous));
        }
        const observations = [];
        mockTaskHttp(t, (options) => {
            const url = new URL(options.path, `http://${options.hostname}:${options.port}`);
            observations.push({
                origin: url.origin,
                path: url.pathname,
                limit: url.searchParams.get('limit'),
                status: url.searchParams.get('status'),
                queryKeys: [...url.searchParams.keys()],
                authorization: new Headers(options.headers).get('authorization'),
                direct: options.agent === false,
                signal: options.signal instanceof AbortSignal,
            });
            return Response.json({ data: [] });
        });
        const watch = watchFixture(t);
        watch.change();
        await watch.tick(10);
        assert.deepEqual(watch.actions, ['start', 'build', 'start']);
        assert.deepEqual(observations.map((item) => item.status), ['running', 'queued', 'running', 'queued']);
        for (const { status, ...request } of observations) {
            assert.deepEqual(request, {
                origin: `http://127.0.0.1:${Number(process.env.COMFYUI2API_PORT || 8300)}`,
                path: '/api/tasks',
                limit: '1',
                queryKeys: ['status', 'limit'],
                authorization: expected,
                direct: true,
                signal: true,
            });
        }
    });
}

test('任务表不可读时保留引擎；构建期间接到的任务完成后直接用新产物重启', async (t) => {
    let response = () => new Response(null, { status: 503 });
    const observed = [];
    mockTaskHttp(t, ({ path }) => {
        const url = new URL(path, 'http://127.0.0.1');
        assert.equal(url.pathname, '/api/tasks');
        assert.equal(url.searchParams.get('limit'), '1');
        const status = url.searchParams.get('status');
        observed.push(status);
        return response(status);
    });
    const watch = watchFixture(t);
    watch.change();
    await watch.tick(10);
    for (const status of [401, 403, 302]) {
        response = () => new Response(null, {
            status,
            ...(status === 302 ? { headers: { Location: 'https://redirect.invalid/' } } : {}),
        });
        await watch.tick(100);
        assert.deepEqual(watch.actions, ['start']);
    }
    response = (state) => Response.json({ data: [], ignored: state === 'queued' ? 'x'.repeat(256 * 1024) : '' });
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start']);
    response = () => Response.json({ data: null });
    await watch.tick(100);
    response = () => Response.json({ data: [{}] });
    await watch.tick(100);
    response = () => { throw new Error('offline'); };
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start']);

    let runningChecks = 0;
    response = status => Response.json({ data: status === 'running' && ++runningChecks > 1 ? [{ status: 'running' }] : [] });
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start', 'build']);
    // The queued query can independently keep the old process alive.
    response = status => Response.json({ data: status === 'queued' ? [{ status: 'queued' }] : [] });
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start', 'build']);
    response = () => Response.json({ data: [] });
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start', 'build', 'start']);
    assert.deepEqual(new Set(observed), new Set(['running', 'queued']));
});

test('等待重启时继续保存，只加载最新构建', async (t) => {
    let busy = false;
    const watch = watchFixture(t, {
        isBusy: () => busy,
        build: () => { watch.actions.push('build'); busy = true; },
    });
    watch.change();
    await watch.tick(10);
    watch.change();
    await watch.tick(10);
    busy = false;
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start', 'build', 'build']);
    busy = false;
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start', 'build', 'build', 'start']);
});

test('构建失败后只在下次保存时重试', async (t) => {
    let attempts = 0;
    const watch = watchFixture(t, {
        isBusy: () => false,
        build: () => { if (++attempts === 1) throw new Error('compile failed'); },
    });
    watch.change();
    await watch.tick(10);
    await watch.tick(100);
    assert.deepEqual(watch.actions, ['start']);
    watch.change();
    await watch.tick(10);
    assert.equal(attempts, 2);
    assert.deepEqual(watch.actions, ['start', 'start']);
});

test('--build 识别空子模块；已有产物按热更新相同的源码范围判断是否过期', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-engine-cli-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const script = path.join(tmp, 'scripts', 'dev-engine.mjs');
    const engine = path.join(tmp, 'comfyui2api');
    fs.mkdirSync(path.dirname(script));
    fs.copyFileSync(new URL('./dev-engine.mjs', import.meta.url), script);
    fs.mkdirSync(engine);
    // 只运行 CLI：用本地替身记录 npm 调用，不安装依赖或执行子仓库脚本。
    const windows = process.platform === 'win32';
    fs.writeFileSync(path.join(tmp, windows ? 'npm.cmd' : 'npm'),
        windows ? '@echo npm %*\r\n' : '#!/bin/sh\necho npm "$@"\n', { mode: 0o755 });
    const run = () => spawnSync(process.execPath, [script, '--build'], {
        cwd: tmp, encoding: 'utf8', env: { ...process.env, PATH: tmp },
    });
    const missing = run();
    assert.equal(missing.status, 1);
    assert.match(missing.stdout + missing.stderr, /git submodule update --init/);
    assert.doesNotMatch(missing.stdout, /npm install/);

    fs.writeFileSync(path.join(engine, 'package.json'), '{}');
    fs.mkdirSync(path.join(engine, 'node_modules'));
    const entry = path.join(engine, 'dist', 'cli', 'serve.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '');
    fs.utimesSync(entry, 1, 1);
    const src = path.join(engine, 'web', 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'engine.test.ts'), '');
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);
    assert.doesNotMatch(clean.stdout, /npm run build/);
    fs.writeFileSync(path.join(src, 'engine.mjs'), '');
    const stale = run();
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stdout, /npm run build/);
});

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
