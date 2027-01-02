// Use only against an isolated deployment. seed creates a fixture project/media;
// verify checks the same records after a container restart/recreation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const [mode, baseArg, fixtureFile] = process.argv.slice(2);
if (!['seed', 'verify'].includes(mode) || !baseArg || !fixtureFile) throw new Error('Use: node scripts/test-deployment.mjs seed|verify <isolated-backend-url> <fixture.json> [--browser]');
const base = baseArg.replace(/\/$/, '');
const token = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
if (!token) throw new Error('Set INFINITE_CANVAS_BACKEND_TOKEN for the isolated test deployment');
const origin = new URL(base).origin;
const headers = { Authorization: `Bearer ${token}`, Origin: origin, 'Content-Type': 'application/json' };
const call = (route, options = {}) => fetch(`${base}${route}`, { headers, ...options });
const json = async (route, body) => {
    const response = await call(route, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
    assert.ok(response.ok, `${route}: HTTP ${response.status}`);
    return response.json();
};
const deadline = Date.now() + 60_000; // Diagnostic readiness wait, not a product timeout.
for (;;) {
    try { if ((await call('/health')).ok) break; } catch {}
    if (Date.now() >= deadline) throw new Error('Isolated deployment did not become ready');
    await new Promise(resolve => setTimeout(resolve, 250));
}
for (const route of ["/config", "/canvas/projects", "/mcp"]) {
    const denied = await fetch(`${base}${route}`, { headers: { Origin: origin } });
    assert.equal(denied.status, 401, `${route} requires the deployment token`);
    await denied.body?.cancel();
}
assert.equal((await call('/canvas/projects', { headers: { ...headers, Origin: 'https://untrusted.invalid' } })).status, 403);
assert.equal((await json('/config')).ok, true);

let fixture;
if (mode === 'seed') {
    const id = `deployment-${randomUUID()}`;
    fixture = { id, title: `Deployment smoke ${id}`, operationId: randomUUID() };
    await json('/canvas/projects', { id, title: fixture.title, nodes: [], connections: [], viewport: { x: 0, y: 0, zoom: 1 } });
    fixture.command = { operationId: fixture.operationId, expectedRevision: 0, source: { clientId: 'deployment-smoke', kind: 'browser', label: 'Isolated deployment smoke' }, operations: [{ type: 'add_node', id: 'smoke-text', nodeType: 'text', title: 'Persisted text', position: { x: 0, y: 0 }, metadata: { content: 'Persists across restart' } }] };
    const applied = await json(`/canvas/projects/${id}/ops`, fixture.command);
    assert.equal(applied.revision, 1);
    const archived = await json('/media/upload', { name: 'smoke.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2l9sAAAAASUVORK5CYII=' });
    fixture.storageKey = archived.media.storageKey;
    fs.mkdirSync(path.dirname(path.resolve(fixtureFile)), { recursive: true });
    fs.writeFileSync(fixtureFile, JSON.stringify(fixture, null, 2));
} else fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
const loaded = await json(`/canvas/projects/${fixture.id}`);
assert.equal(loaded.project.title, fixture.title);
assert.equal(loaded.project.nodes[0].metadata.content, 'Persists across restart');
const replay = await json(`/canvas/projects/${fixture.id}/ops`, fixture.command);
assert.equal(replay.duplicated, true);
assert.equal(replay.revision, 1);
const media = await call(`/media/${encodeURIComponent(fixture.storageKey)}`);
assert.equal(media.status, 200);
assert.ok((await media.arrayBuffer()).byteLength > 0);
const controller = new AbortController();
try {
    const events = await call('/events', { signal: controller.signal });
    assert.match(events.headers.get('content-type'), /text\/event-stream/);
    const reader = events.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event:/);
    await reader.cancel();
} finally { controller.abort(); }

const agentRequire = createRequire(new URL('../canvas-agent/package.json', import.meta.url));
const { Client } = await import(pathToFileURL(agentRequire.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
const { StreamableHTTPClientTransport } = await import(pathToFileURL(agentRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js')).href);
const client = new Client({ name: 'isolated-deployment-smoke', version: '1' });
try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    assert.ok((await client.listTools()).tools.length > 0);
} finally { await client.close(); }

if (process.argv.includes('--browser')) {
    const { chromium } = await import('playwright');
    // Verify the exact persisted project through the same proxy before involving React.
    // An authenticated socket failure is distinct from a route that never opens one.
    const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
    const { WebSocket } = backendRequire('ws');
    const socketUrl = new URL(base + '/canvas/realtime');
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    socketUrl.search = new URLSearchParams({ token, projectId: fixture.id, clientId: 'deployment-direct-probe' });
    await new Promise((resolve, reject) => {
        const socket = new WebSocket(socketUrl, { origin });
        let finished = false;
        const fail = () => finish(new Error('Direct authenticated fixture WebSocket probe failed'));
        const timer = setTimeout(fail, 10_000);
        function finish(error) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            socket.terminate();
            if (error) reject(error); else resolve();
        }
        socket.once('error', fail);
        socket.once('open', () => socket.send(JSON.stringify({ type: 'subscribe', afterRevision: 0 })));
        socket.on('message', data => {
            try {
                const value = JSON.parse(String(data));
                if (value.type === 'canvas.sync' && value.projectId === fixture.id && value.revision === replay.revision) finish();
            } catch { /* malformed/unrelated frames do not prove sync */ }
        });
    });
    console.log('Direct authenticated fixture WebSocket verified before browser navigation');
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    try {
        const context = await browser.newContext();
        await context.addInitScript(value => {
            localStorage.setItem('backend-token', value);
            window.__deploymentBackendConnected = 0;
            window.addEventListener('backend-connected', () => window.__deploymentBackendConnected++);
        }, token);
        const page = await context.newPage();
        const realtimePath = `${new URL(base).pathname}/canvas/realtime`;
        const ownerPath = `${new URL(base).pathname}/canvas/projects/${fixture.id}/production-context`;
        const startedAt = Date.now();
        const trace = [];
        const record = (event, detail) => {
            trace.push({ elapsedMs: Date.now() - startedAt, event, ...detail });
            if (trace.length > 160) trace.shift();
        };
        const isFixtureSocket = socket => {
            const url = new URL(socket.url());
            return url.pathname === realtimePath && url.searchParams.get('projectId') === fixture.id;
        };
        // Only path/method/status and protocol message types, never URLs with query
        // credentials, response payloads, arbitrary console text, or prompt contents.
        const apiPath = url => new URL(url).pathname.split(fixture.id).join(':fixture');
        page.on('request', request => {
            const route = apiPath(request.url());
            if (route.startsWith(`${new URL(base).pathname}/`)) record('http.request', { method: request.method(), path: route });
        });
        page.on('response', response => {
            const route = apiPath(response.url());
            if (route.startsWith(`${new URL(base).pathname}/`)) record('http.response', { status: response.status(), path: route });
        });
        page.on('requestfailed', request => {
            const code = request.failure()?.errorText;
            record('http.failed', { path: apiPath(request.url()), code: /^net::ERR_[A-Z0-9_]+$/.test(code || '') ? code : 'unknown' });
        });
        page.on('framenavigated', frame => { if (frame === page.mainFrame()) record('nav.main', { path: apiPath(frame.url()) }); });
        page.on('pageerror', error => record('page.error', { name: error.name }));
        let socketCount = 0;
        let syncedSocket;
        let syncedSocketClosed = false;
        let resolveSync;
        const sync = new Promise(resolve => { resolveSync = resolve; });
        page.on('websocket', socket => {
            if (!isFixtureSocket(socket)) return;
            const connection = ++socketCount;
            record('ws.created', { connection });
            const frameType = payload => { try { return JSON.parse(String(payload)).type; } catch { return 'unparseable'; } };
            const knownTypes = new Set(['subscribe', 'ack', 'presence', 'presence.peer', 'presence.leave', 'canvas.sync', 'canvas.event', 'canvas.error']);
            const safeType = payload => { const type = frameType(payload); return knownTypes.has(type) ? type : 'other'; };
            socket.on('framesent', ({ payload }) => record('ws.sent', { connection, type: safeType(payload) }));
            socket.on('framereceived', ({ payload }) => {
                record('ws.received', { connection, type: safeType(payload) });
                let value;
                try { value = JSON.parse(String(payload)); } catch { return; }
                if (value?.type === 'canvas.sync' && value.projectId === fixture.id && !syncedSocket) {
                    syncedSocket = socket;
                    resolveSync();
                }
            });
            socket.on('socketerror', () => record('ws.error', { connection }));
            socket.on('close', () => {
                record('ws.closed', { connection });
                if (socket === syncedSocket) syncedSocketClosed = true;
            });
        });
        // Reproduce the startup ordering: the persisted canvas must be usable
        // before structured settings finish hydrating and announce backend-connected.
        // Do not mock a response; the real authenticated request is deferred only.
        let releaseSettings;
        const settingsGate = new Promise(resolve => { releaseSettings = resolve; });
        await page.route('**/settings/ai-config?*', async route => {
            if (route.request().method() === 'GET') await settingsGate;
            await route.continue();
        });
        let syncTimer;
        try {
            // Observe from before navigation with the original 30s deadline. Race
            // the whole operation, so a navigation failure cannot leave an unhandled
            // rejecting promise or hide the actual WebSocket diagnostics.
            await Promise.race([
                Promise.all([page.goto(`${origin}/canvas/${fixture.id}`, { waitUntil: 'domcontentloaded' }), sync]),
                new Promise((_, reject) => {
                    syncTimer = setTimeout(() => reject(new Error('Browser did not establish fixture canvas.sync (direct proxy probe passed)')), 30_000);
                }),
            ]);
            await page.getByText('Persists across restart', { exact: true }).first().waitFor();
            const canvas = page.locator(`[data-canvas-project-id="${fixture.id}"]`);
            const originalSurface = await canvas.elementHandle();
            const recheckedOwner = page.waitForResponse(response => new URL(response.url()).pathname === ownerPath);
            releaseSettings();
            await page.waitForFunction(() => window.__deploymentBackendConnected > 0);
            await recheckedOwner;
            // Allow the owner response to reach React (not just its HTTP headers).
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            assert.equal(await canvas.evaluate((element, original) => element === original, originalSurface), true, 'connection confirmation must not remount the same canvas');
            assert.equal(syncedSocketClosed, false, 'connection confirmation must not close an already synced canvas');
            const connection = await page.evaluate(() => JSON.parse(sessionStorage.getItem('backend-connection')));
            assert.equal(connection.url, base);
        } catch (error) {
            // Distinguish an incorrect route/remount from a slow chunk or a failed
            // realtime handshake. Do not capture search params, tokens or page text.
            try {
                const view = await page.evaluate((id) => ({
                    pathMatches: location.pathname === `/canvas/${id}`,
                    readyState: document.readyState,
                    hasCanvas: Boolean(document.querySelector(`[data-canvas-project-id="${id}"]`)),
                    hasHeader: Boolean(document.querySelector('[data-workspace-header]')),
                    hasCanvasEntry: Boolean(document.querySelector('[data-canvas-entry-state]')),
                    hasCanvasSurface: Boolean(document.querySelector('[data-canvas-surface-state]')),
                    hasRouteError: Boolean(document.querySelector('[data-route-error]')),
                    backendConfirmed: (window.__deploymentBackendConnected || 0) > 0,
                }), fixture.id);
                console.error('Browser deployment view:', JSON.stringify(view));
            } catch { /* browser may already have closed */ }
            console.error('Browser deployment diagnostics:', JSON.stringify(trace));
            throw error;
        } finally {
            clearTimeout(syncTimer);
            releaseSettings();
            await context.close();
        }
    } finally { await browser.close(); }
}
console.log(`Deployment ${mode}: auth, origins, persistence, receipt replay, media, SSE, MCP${process.argv.includes('--browser') ? ', browser WebSocket' : ''} passed`);
