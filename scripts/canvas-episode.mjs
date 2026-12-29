#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

export async function request(route, body) {
    const root = path.join(os.homedir(), '.infinite-canvas-root.json');
    const dir = process.env.INFINITE_CANVAS_DATA_DIR || (fs.existsSync(root) && read(root).dataDir)
        || path.join(os.homedir(), '.infinite-canvas');
    const config = read(path.join(dir, 'backend.json'));
    const base = new URL(config.url || 'http://127.0.0.1:' + config.port);
    const url = new URL(route, base);
    if (!config.token || url.origin !== base.origin || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        throw new Error('需要本机 Backend 配置');
    const response = await fetch(url, {
        method: body ? 'POST' : 'GET', redirect: 'error',
        headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error?.message || data.error || response.statusText),
        { code: data.code, status: response.status, committed: data.committed });
    return data;
}

function id(value) {
    if (!value?.trim() || ['.', '..'].includes(value)) throw new Error('缺少有效 ID');
    return encodeURIComponent(value);
}
const base = episode => '/drama/episodes/' + id(episode) + '/production';
const filename = i => String(i + 1).padStart(3, '0') + '.md';
const snapshot = 'context.json';
const pending = 'pending.json';

// Never follow workspace links or paths from the manifest.
function regular(dir, name) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('不是独立的普通文件 ' + name);
    return file;
}

function save(dir, context, lastReceipt) {
    const tmp = path.join(dir, randomUUID() + '.tmp');
    const json = JSON.stringify({ version: 1, context, hash: hash(context), lastReceipt }, null, 2);
    fs.writeFileSync(tmp, json + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, snapshot));
}

async function inspect(api, episode, clips) {
    const route = base(episode) + '/context' + (clips ? '?clipIds=' + encodeURIComponent(clips) : '');
    const { context } = await api(route);
    if (context?.episodeId !== episode || !Array.isArray(context.clips)) throw new Error('分集上下文不匹配');
    return context;
}

function openWorkspace(dir) {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('工作区必须是普通目录');
    const { version, context, hash: expected } = read(regular(dir, snapshot));
    if (version !== 1 || hash(context) !== expected) throw new Error('上下文格式未知或已改动，请保留修改并重新导出');
    return context;
}

function changes(dir, context) {
    return context.clips.flatMap((clip, i) => {
        const file = filename(i);
        const prompt = normalize(fs.readFileSync(regular(dir, file), 'utf8'));
        if (prompt === normalize(clip.prompt)) return [];
        if (!prompt.trim() || !clip.shotId) throw new Error(file + ' 缺少正文或镜头绑定');
        return [{ clip, file, prompt }];
    });
}

async function apply(dir, api) {
    const initial = openWorkspace(dir);
    const file = path.join(dir, pending);
    let tx;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
        tx = read(regular(dir, pending));
    } else {
        const edits = changes(dir, initial);
        if (!edits.length) return { ok: true, changed: 0 };
        // New Backend supplies the same per-Clip authoring basis as the
        // installed CLI. Only old on-disk workspaces use the legacy read-and-
        // rebase path, retaining exact response-loss semantics.
        const hasBasis=edits.every(({clip})=>/^[a-f0-9]{64}$/.test(clip.promptBasis||""));
        if(hasBasis){
            tx={episodeId:initial.episodeId,operationId:randomUUID(),productionRevision:initial.productionRevision,
                canvasRevision:initial.canvasRevision,updates:edits.map(({clip,prompt})=>({clipId:clip.clipId,prompt,promptBasis:clip.promptBasis}))};
            fs.writeFileSync(file,JSON.stringify(tx),{flag:"wx",mode:0o600});
        }else{
            const current = await inspect(api, initial.episodeId, edits.map(e => e.clip.clipId).join(','));
            if (current.projectId !== initial.projectId) throw new Error('分集已更换画布');
            const now = new Map(current.clips.map(c => [c.clipId, c]));
            const updates = [], conflicts = [];
            for (const { clip, prompt } of edits) {
                const latest = now.get(clip.clipId);
                if (!latest || !['nodeId', 'segmentId', 'shotId', 'shots', 'references', 'duration', 'selectedVideoModel', 'h3ParameterOverrides']
                    .every(key => isDeepStrictEqual(latest[key], clip[key]))) conflicts.push(clip.clipId);
                else if (normalize(latest.prompt) === prompt) clip.prompt = prompt;
                else if (latest.prompt !== clip.prompt) conflicts.push(clip.clipId);
                else updates.push({ clipId: clip.clipId, prompt });
            }
            if (conflicts.length) throw new Error('正文或依赖已改变，保留本地稿：' + conflicts.join(', '));
            if (!updates.length) {
                save(dir, initial);
                return { ok: true, changed: 0 };
            }
            tx = { episodeId: initial.episodeId, operationId: randomUUID(),
                productionRevision: current.productionRevision, canvasRevision: current.canvasRevision, updates };
            fs.writeFileSync(file, JSON.stringify(tx), { flag: 'wx', mode: 0o600 });
        }
    }
    if (tx.episodeId !== initial.episodeId || !tx.operationId) throw new Error('待确认操作不属于本分集');
    const updates = tx.updates.map(({ clipId, prompt,promptBasis }) => {
        const clip = initial.clips.find(c => c.clipId === clipId);
        if (!clip || !prompt?.trim()) throw new Error('待确认操作的片段或正文无效');
        if(promptBasis&&promptBasis!==clip.promptBasis){
            // A prior successful apply may have written the new snapshot but
            // not yet removed the pending file. Only the original saved
            // receipt can prove this is such a replay.
            const saved=read(regular(dir,snapshot)).lastReceipt;
            if(saved?.operationId!==tx.operationId||normalize(clip.prompt)!==normalize(prompt))throw new Error("待确认操作的正文基线已变化");
        }
        return { clip, prompt,promptBasis };
    });
    const body = { operationId: tx.operationId, expectedRevision: tx.productionRevision,
        ops: updates.map(({ clip, prompt,promptBasis }) => ({
            type: 'set_director_clip_prompt', prompt,
            ...(promptBasis?{nodeId:clip.nodeId,segmentId:clip.segmentId,expectedPromptBasis:promptBasis}:{shotId:clip.shotId,canvasRevision:tx.canvasRevision}),
            confirmed: true, allowDirectClipEdit: true,
            reason: '分集工作区批量保存正文',
        })) };
    let result;
    try {
        result = await api(base(initial.episodeId) + '/ops?intent=edit_only', body);
    } catch (err) {
        // Unknown outcomes retain the original operation even if local files change.
        if ([400, 409, 422].includes(err.status) && !err.committed) fs.unlinkSync(file);
        throw err;
    }
    if (!result.ok || result.operationId !== tx.operationId || result.count !== updates.length)
        throw new Error('未确认保存结果，保留原操作 ' + tx.operationId);
    for (const { clip, prompt } of updates) {clip.prompt=prompt;delete clip.promptBasis;}
    save(dir, initial, result);
    fs.unlinkSync(file);
    return { ...result, changed: updates.length, remaining: changes(dir, initial).map(x => x.file) };
}

export async function runEpisode(argv, api = request) {
    const [action, target, arg, selected] = argv;
    if (action === 'inspect' && target && argv.length <= 3) return inspect(api, target, arg);
    if (action === 'progress' && target && arg && argv.length === 3)
        return api('/drama/' + id(target) + '/pipeline/status?view=episode_progress&episodeId=' + id(arg));
    if (action === 'checkout' && target && arg && argv.length <= 4) {
        const context = await inspect(api, target, selected);
        if (!context.clips.length) throw new Error('没有可导出的片段');
        const dir = path.resolve(arg);
        fs.mkdirSync(dir, { mode: 0o700 });
        const files = context.clips.map((clip, i) => {
            const file = filename(i);
            fs.writeFileSync(path.join(dir, file), normalize(clip.prompt), { flag: 'wx', mode: 0o600 });
            return { file, clipId: clip.clipId };
        });
        save(dir, context);
        return { ok: true, episodeId: target, dir, files };
    }
    if (action === 'diff' && target && argv.length === 2) {
        const context = openWorkspace(target);
        return { episodeId: context.episodeId, pending: fs.existsSync(path.join(target, pending)),
            changes: changes(target, context).map(({ clip, file, prompt }) =>
                ({ file, clipId: clip.clipId, before: clip.prompt, after: prompt })) };
    }
    if (action === 'apply' && target && arg === '--edit-only' && argv.length === 3) return apply(target, api);
    throw new Error('inspect EPISODE [CLIPS] | checkout EPISODE NEW_DIR [CLIPS] | diff DIR | apply DIR --edit-only | progress DRAMA EPISODE');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try { console.log(JSON.stringify(await runEpisode(process.argv.slice(2)), null, 2)); }
    catch (err) {
        console.error(JSON.stringify({ ok: false, code: err.code, error: err.message }));
        process.exitCode = 1;
    }
}
