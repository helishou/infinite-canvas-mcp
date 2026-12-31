import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Check file contents rather than timestamps: checkout, restored files and missing
// outputs must all invalidate the cache. Never include dependency/build directories.
async function fingerprint(root, entries) {
    const hash = crypto.createHash('sha256');
    const visit = async (relative) => {
        const full = path.join(root, relative);
        let stat;
        try { stat = await fs.stat(full); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            hash.update(JSON.stringify([relative, 'missing']));
            return;
        }
        if (stat.isDirectory()) {
            hash.update(JSON.stringify([relative, 'directory']));
            for (const name of (await fs.readdir(full)).sort()) {
                if (['node_modules', 'dist', '.git', '.codegraph'].includes(name)) continue;
                await visit(path.join(relative, name));
            }
        } else {
            const digest = crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex');
            hash.update(JSON.stringify([relative, digest]));
        }
    };
    for (const entry of entries) await visit(entry);
    return hash.digest('hex');
}

export async function prepareDevServices(root, groups, runBuild) {
    const cacheFile = path.join(root, 'node_modules', '.cache', 'infinite-canvas', 'startup-builds.json');
    let cache = {};
    try { cache = JSON.parse(await fs.readFile(cacheFile, 'utf8')); } catch { /* first run or invalid cache */ }
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) cache = {};
    for (const group of groups) {
        const inputs = await fingerprint(root, group.inputs);
        const outputs = await fingerprint(root, group.outputs);
        const previous = cache[group.name];
        if (previous?.inputs === inputs && previous.outputs === outputs) {
            console.log(`[dev-local] ${group.name}: unchanged, using verified build`);
            continue;
        }
        console.log(`[dev-local] ${group.name}: source/dependencies/output changed, building...`);
        await runBuild(group);
        // Do not bless a build if someone edited a source while it was running.
        if (inputs !== await fingerprint(root, group.inputs)) {
            delete cache[group.name];
        } else {
            cache[group.name] = { inputs, outputs: await fingerprint(root, group.outputs) };
        }
        await fs.mkdir(path.dirname(cacheFile), { recursive: true });
        await fs.writeFile(cacheFile, `${JSON.stringify(cache, null, 2)}\n`);
    }
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
    const root = path.resolve(path.dirname(script), '..');
    const sharedInputs = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'scripts/prepare-dev-services.mjs'];
    await prepareDevServices(root, [
        // 只登记 build:plugins 真正读取的输入。minimax-h3 是宿主内置插件（Web 直接 import 源码），
        // 编辑它不应触发官方插件重建；template 是脚手架，不参与分发构建。
        { name: 'plugins', inputs: [...sharedInputs, 'scripts/build-official-plugins.mjs', 'plugins/canvas/registry', 'plugins/canvas/sdk',
            'plugins/canvas/markdown', 'plugins/canvas/svg', 'plugins/canvas/html', 'plugins/canvas/panorama', 'plugins/canvas/sticky-note'],
            outputs: ['plugins/canvas/registry/dist', 'web/public/plugins'], build: [{ cwd: root, args: ['scripts/build-official-plugins.mjs'] }] },
        { name: 'canvas-agent', inputs: [...sharedInputs, 'canvas-agent/src', 'canvas-agent/scripts', 'canvas-agent/package.json', 'canvas-agent/tsconfig.json', '.agents/runtime/canvas-video-production-sop'],
            outputs: ['canvas-agent/dist'], build: [
                { cwd: path.join(root, 'canvas-agent'), args: ['scripts/build-tsc.mjs'] },
                { cwd: path.join(root, 'canvas-agent'), args: ['--stack-size=8000', 'scripts/bundle-production-sop.mjs'] },
            ] },
        { name: 'media-engine', inputs: [...sharedInputs, 'media-engine/src', 'media-engine/package.json', 'media-engine/tsconfig.json'],
            outputs: ['media-engine/dist'], build: [
                { cwd: path.join(root, 'media-engine'), args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'] },
            ] },
    ], (group) => {
        for (const step of group.build) {
            const result = spawnSync(process.execPath, step.args, { cwd: step.cwd, stdio: 'inherit', windowsHide: true });
            if (result.error) throw result.error;
            if (result.status !== 0) throw new Error(`${group.name} build failed (${result.status ?? result.signal})`);
        }
    });
}
