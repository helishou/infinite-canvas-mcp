import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

function newestSourceTime(directory = engineDir) {
    let newest = 0;
    const visit = (dir) => {
        for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
            if (name.name === 'node_modules' || name.name === 'dist' || name.name === '.git') continue;
            const full = path.join(dir, name.name);
            if (name.isDirectory()) visit(full);
            else if (/\.(ts|tsx|mts|cts|json)$/.test(name.name)) newest = Math.max(newest, fs.statSync(full).mtimeMs);
        }
    };
    for (const dir of ['src', 'web/src']) {
        const full = path.join(directory, dir);
        if (fs.existsSync(full)) visit(full);
    }
    return newest;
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

async function defaultIsBusy() {
    // 不打断在途生成：引擎自己的任务表才是在跑的真值，ComfyUI 队列只是下游。
    try {
        const response = await fetch(`http://127.0.0.1:${port}/api/tasks`, { signal: AbortSignal.timeout(2000) });
        if (!response.ok) return false;
        const body = await response.json();
        const tasks = Array.isArray(body?.data) ? body.data : [];
        return tasks.some((task) => ["running", "queued"].includes(String(task?.status || "").toLowerCase()));
    } catch {
        return false; // 查不到任务状态时按空闲处理，不能让热更新永久卡住
    }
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
    directories = ['src', 'web/src'].map((dir) => path.join(engineDir, dir)).filter(fs.existsSync),
    debounceMs = 500,
    retryMs = 2000,
} = {}) {
    let child, stopped = false, restarting = false, reloading = false, pending = false, debounce, retry, busyReported = false;
    const watchers = [];

    function startChild() {
        child = spawnChild();
        child.once('exit', (code) => {
            if (stopped) return;
            if (restarting) {
                restarting = false;
                reloading = false;
                startChild();
                if (pending) { pending = false; void reload(); }
                return;
            }
            reloading = false;
            process.exit(code ?? 0);
        });
    }

    async function reload() {
        if (stopped || reloading || !child) return;
        if (await isBusy()) {
            if (!busyReported) { emit('引擎有在途生成任务，推迟热更新；等待任务完成后重启'); busyReported = true; }
            clearTimeout(retry);
            retry = setTimeout(() => { retry = undefined; void reload(); }, retryMs);
            return;
        }
        busyReported = false;
        pending = false; // 消费触发本轮的变化；构建期间若有新变化，watch 会重新置位
        reloading = true;
        const target = child;
        emit('源码变化：重建 dist（tsc + vite build）...');
        try { build(); }
        catch (error) {
            emit(`构建失败，保留当前引擎：${error instanceof Error ? error.message : String(error)}`);
            reloading = false;
            return;
        }
        if (stopped) { reloading = false; return; }
        emit('重启引擎以加载新构建...');
        restarting = true;
        try { target.kill(); } catch { /* 已退出 */ }
    }

    for (const directory of directories) {
        watchers.push(fs.watch(directory, { recursive: true }, (_event, name) => {
            const relative = String(name || '');
            if (!/\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(relative)) return;
            if (/\.test\./.test(relative) || /\.d\.ts$/.test(relative)) return;
            pending = true;
            clearTimeout(debounce);
            debounce = setTimeout(() => { debounce = undefined; void reload(); }, debounceMs);
        }));
    }

    startChild();

    return {
        stop(signal = 'SIGTERM') {
            if (stopped) return;
            stopped = true;
            clearTimeout(debounce);
            clearTimeout(retry);
            for (const watcher of watchers) watcher.close();
            if (child) {
                try { child.kill(signal); } catch { /* 已退出 */ }
            }
        },
    };
}

async function main() {
    const buildOnly = process.argv.includes('--build');
    if (!fs.existsSync(engineDir)) {
        log(`找不到引擎目录 ${engineDir}：先执行 git submodule update --init`);
        process.exit(1);
    }
    if (!buildOnly && await portOpen(port)) {
        log(`端口 ${port} 已在监听，复用已运行的引擎`);
        return;
    }
    if (!fs.existsSync(path.join(engineDir, 'node_modules'))) {
        log('安装引擎依赖（首次启动）...');
        run('npm', ['install', '--no-audit', '--no-fund'], engineDir);
    }
    const stale = !fs.existsSync(entry) || newestSourceTime() > fs.statSync(entry).mtimeMs;
    if (stale) {
        log('引擎源码有更新，构建 dist（tsc + 控制台 vite build）...');
        run('npm', ['run', 'build'], engineDir);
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
