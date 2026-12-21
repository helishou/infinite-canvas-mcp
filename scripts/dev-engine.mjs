import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 执行引擎（comfyui2api 子仓库）的开发启动项。
 *
 * 画布的所有生成都经引擎转发 ComfyUI / RunningHub，所以 dev 栈里它必须和 backend/web 一起起来：
 *   1. 端口 8300 已经在监听 → 直接复用，不重复拉起
 *   2. 缺依赖 → npm install；缺构建产物或源码较新 → npm run build
 *   3. 前台运行 `node dist/cli/serve.js serve --port <port>`
 *   4. 源码变化 → 等引擎空闲后重建 dist 并重启子进程（--no-watch 可关）
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineDir = path.join(root, 'comfyui2api');
const port = Number(process.env.COMFYUI2API_PORT || 8300);
const entry = path.join(engineDir, 'dist', 'cli', 'serve.js');

function log(message) {
    console.log(`[engine] ${message}`);
}

function portOpen(target) {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port: target });
        const done = (open) => { socket.destroy(); resolve(open); };
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
        socket.setTimeout(800, () => done(false));
    });
}

function sourceDirectories() {
    return ['src', 'web/src'].map((dir) => path.join(engineDir, dir)).filter(fs.existsSync);
}

function isEngineSource(name) {
    return /\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name);
}

function needsBuild() {
    if (!fs.existsSync(entry)) return true;
    const builtAt = fs.statSync(entry).mtimeMs;
    const changed = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((file) => {
        if (['node_modules', 'dist', '.git'].includes(file.name)) return false;
        const full = path.join(dir, file.name);
        return file.isDirectory() ? changed(full) : isEngineSource(file.name) && fs.statSync(full).mtimeMs > builtAt;
    });
    return sourceDirectories().some(changed);
}

function run(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败（${result.status ?? result.signal}）`);
}

function defaultBuild() {
    run('npm', ['run', 'build'], engineDir);
}

function defaultSpawnChild() {
    // 告诉引擎「我是带着刚构建好的 dist 起来的」：否则构建与启动只差几秒，
    // /health 会一直报 stale，控制台顶部就是那条「服务端在跑旧构建」的红条。
    // 有 HTTPS_PROXY 时补 --use-env-proxy：Node 默认不读代理变量，而 beam-free 按出口
    // IP 判定地区，中国大陆直连会被上游 403 RegionError 拒掉。
    const proxyFlags = process.env.HTTPS_PROXY || process.env.https_proxy ? ['--use-env-proxy'] : [];
    return spawn(process.execPath, [...proxyFlags, entry, 'serve', '--port', String(port)], {
        cwd: engineDir,
        stdio: 'inherit',
        windowsHide: true,
        env: { ...process.env, COMFYUI2API_DIST_BASELINE: String(Date.now()) },
    });
}

/**
 * 启动前把本地代理接上（仅当环境里还没有代理变量时探测一次）。
 * 没有代理不是失败：付费模型照常直连，只有 beam-free 会 403。
 */
async function ensureProxyEnv() {
    if (process.env.HTTPS_PROXY || process.env.https_proxy) return;
    const candidate = process.env.COMFYUI2API_PROXY || 'http://127.0.0.1:7897';
    let proxyPort = 0;
    try { proxyPort = Number(new URL(candidate).port || 80); } catch { return; }
    if (!proxyPort || !(await portOpen(proxyPort))) {
        log(`未检测到代理 ${candidate}：付费模型直连可用，beam-free 会被上游拒`);
        return;
    }
    process.env.HTTPS_PROXY = candidate;
    process.env.HTTP_PROXY = candidate;
    process.env.NO_PROXY = process.env.NO_PROXY || '127.0.0.1,localhost,::1';
    log(`已挂本地代理 ${candidate}（beam-free 需要）`);
}

const ACTIVE_ENGINE_TASK_STATES = ['running', 'queued'];
// Each probe requests one task summary; oversized or invalid replies are not evidence of idleness.
const MAX_TASK_PROBE_BYTES = 256 * 1024;

function taskStateProbe(status, token) {
    const query = new URLSearchParams({ status, limit: '1' });
    return new Promise((resolve, reject) => {
        // Do not let a configured HTTP proxy or a redirect receive the engine token.
        // A one-off HTTP agent makes a direct connection, and http.get never follows redirects.
        const request = http.get({
            hostname: '127.0.0.1',
            port,
            path: `/api/tasks?${query}`,
            agent: false,
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(2000),
        }, async (response) => {
            if (!(response.statusCode >= 200 && response.statusCode < 300)) {
                response.destroy();
                resolve(null);
                return;
            }
            try {
                const chunks = [];
                let size = 0;
                for await (const chunk of response) {
                    size += chunk.length;
                    if (size > MAX_TASK_PROBE_BYTES) {
                        resolve(null);
                        return; // Closing the response iterator destroys the unread stream.
                    }
                    chunks.push(chunk);
                }
                const tasks = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.data;
                resolve(Array.isArray(tasks) && tasks.every(task => task?.status === status) ? tasks.length > 0 : null);
            } catch (error) {
                reject(error);
            }
        });
        request.once('error', reject);
    });
}

async function defaultIsBusy() {
    // A page of terminal jobs can hide an older running job. An unreadable
    // result must never count as idle. Use the same token precedence as the CLI.
    const token = process.env.COMFYUI2API_TOKEN ?? process.env.MEDIA_ENGINE_TOKEN ?? '';
    const statuses = await Promise.all(ACTIVE_ENGINE_TASK_STATES.map(status =>
        taskStateProbe(status, token).catch(() => null)));
    if (statuses.includes(true)) return true;
    return statuses.every(status => status === false) ? false : null;
}

/**
 * 启动引擎子进程并监听源码变化。变化 → debounce → 等空闲 → 重建 dist → 重启子进程。
 * 依赖注入仅为测试与特殊启动方式留口子，正常启动全部走上面的 default* 实现。
 */
export function startEngineWatch({
    build = defaultBuild,
    spawnChild = defaultSpawnChild,
    isBusy = defaultIsBusy,
    log: emit = log,
    directories = sourceDirectories(),
    debounceMs = 500,
    retryMs = 2000,
} = {}) {
    let child, pending, timer, waitMessage;
    let stopped = false, restarting = false, checking = false;
    const watchers = [];

    // 防抖和等待空闲共用一个唤醒点。新保存会替代旧轮询，不会再触发第二次重启。
    function schedule(delay) {
        clearTimeout(timer);
        timer = setTimeout(() => { timer = undefined; void reload(); }, delay);
    }

    function startChild() {
        child = spawnChild();
        child.once('exit', (code) => {
            if (stopped) return;
            if (!restarting) return process.exit(code ?? 0);
            restarting = false;
            startChild();
            void reload(); // 退出期间可能又保存了源码。
        });
    }

    async function reload() {
        if (checking || restarting) return;
        while (!stopped && pending && !timer) {
            // 先占住检查，再等待响应；期间的保存只更新 pending。
            checking = true;
            let busy;
            try { busy = await isBusy(); }
            catch { busy = null; }
            finally { checking = false; }
            if (stopped || timer) return;
            if (busy !== false) {
                const message = busy
                    ? '引擎有在途生成任务，推迟热更新；等待任务完成后重启'
                    : '无法确认引擎空闲，推迟热更新；请检查 /api/tasks';
                if (message !== waitMessage) emit(message);
                waitMessage = message;
                schedule(retryMs);
                return;
            }
            waitMessage = undefined;
            const action = pending;
            pending = undefined;
            if (action === 'restart') {
                emit('重启引擎以加载新构建...');
                restarting = true;
                try { child.kill(); }
                catch (error) {
                    restarting = false;
                    emit(`引擎重启失败：${error instanceof Error ? error.message : String(error)}`);
                }
                return;
            }
            emit('源码变化：重建 dist（tsc + vite build）...');
            try { build(); }
            catch (error) {
                emit(`构建失败，保留当前引擎：${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            // 构建时旧进程仍可接单。重启前再核对一次，等待期间复用产物。
            pending = 'restart';
        }
    }

    for (const directory of directories) {
        watchers.push(fs.watch(directory, { recursive: true }, (_event, name) => {
            if (stopped || !isEngineSource(String(name || ''))) return;
            pending = 'build';
            schedule(debounceMs);
        }));
    }

    startChild();

    return {
        stop(signal = 'SIGTERM') {
            if (stopped) return;
            stopped = true;
            clearTimeout(timer);
            for (const watcher of watchers) watcher.close();
            if (child) {
                try { child.kill(signal); } catch { /* 已退出 */ }
            }
        },
    };
}

async function main() {
    const buildOnly = process.argv.includes('--build');
    if (!buildOnly && await portOpen(port)) {
        log(`端口 ${port} 已在监听，复用已运行的引擎`);
        return;
    }
    // 未初始化的 Git 子模块也有空目录，不能在这里调用 npm 而误用父仓库。
    if (!fs.existsSync(path.join(engineDir, 'package.json'))) {
        throw new Error('缺少 comfyui2api/package.json：先执行 git submodule update --init -- comfyui2api');
    }
    if (!fs.existsSync(path.join(engineDir, 'node_modules'))) {
        log('安装引擎依赖（首次启动）...');
        run('npm', ['install', '--no-audit', '--no-fund'], engineDir);
    }
    if (needsBuild()) {
        log('引擎源码有更新，构建 dist（tsc + 控制台 vite build）...');
        defaultBuild();
    }
    if (buildOnly) {
        log('构建完成（--build）');
        return;
    }
    await ensureProxyEnv();
    log(`启动 comfyui2api → http://127.0.0.1:${port}/`);
    const watch = !process.argv.includes('--no-watch') && !process.env.COMFYUI2API_NO_WATCH;
    if (!watch) log('热更新已关闭（--no-watch / COMFYUI2API_NO_WATCH）');
    const controller = startEngineWatch(watch ? {} : {
        directories: [], // 只启动子进程，不监听源码
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.stop(signal));
    process.once('exit', () => controller.stop());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(`[engine] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    });
}
