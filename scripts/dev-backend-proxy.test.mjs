import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import test from 'node:test';
import { createStableBackendProxy } from './dev-backend-proxy.mjs';
import { readLockStatus } from './dev-backend-watch.mjs';

const WebSocket = createRequire(new URL('../backend/package.json', import.meta.url))('ws');

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
}

async function close(server) {
    if (server.listening) await new Promise(resolve => server.close(resolve));
}

test('holds the public request through reload and forwards it once when the Backend is ready', async t => {
    let requests = 0;
    const backend = http.createServer((req, res) => { requests++; res.end('ok'); });
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 200 });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });
    const port = proxy.server.address().port;
    const pending = fetch(`http://127.0.0.1:${port}/mcp`);
    setTimeout(() => proxy.setBackendReady(true), 25);
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
    assert.equal(requests, 1);
});

test('returns structured 503 after the readiness wait expires', async t => {
    const backend = http.createServer();
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 20 });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/mcp`);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
    assert.equal((await response.json()).code, 'BACKEND_RELOADING');
});

test('preserves waiting requests across repeated not-ready notifications', async t => {
    let requests = 0;
    const backend = http.createServer((req, res) => { requests++; res.end('ready'); });
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 500 });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });
    const received = once(proxy.server, 'request');
    const pending = fetch(`http://127.0.0.1:${proxy.server.address().port}/canvas/projects/P/collaboration`);
    await received;
    proxy.setBackendReady(false);
    proxy.setBackendReady(false);
    assert.equal(requests, 0);
    proxy.setBackendReady(true);
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ready');
    assert.equal(requests, 1);
});

test('not-ready notifications preserve the original readiness deadline', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 1, readyWaitMs: 30 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    const received = once(proxy.server, 'request');
    const pending = fetch(`http://127.0.0.1:${proxy.server.address().port}/canvas/projects`);
    await received;
    proxy.setBackendReady(false);
    const response = await pending;
    assert.equal(response.status, 503);
    const data = await response.json();
    assert.equal(data.code, 'BACKEND_RELOADING');
    assert.match(data.error, /30ms/);
});

test('answers health probes immediately with BACKEND_RELOADING instead of holding them', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 1, readyWaitMs: 3000 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/health`);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
    const data = await response.json();
    assert.equal(data.code, 'BACKEND_RELOADING');
    assert.ok(Date.now() - started < 1000, '探活不能等 readiness 超时');
});

test('waits for a competing watcher to release the public port before binding', async t => {
    const occupied = http.createServer();
    const port = await listen(occupied);
    const backend = http.createServer((_req, res) => res.end('ready'));
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port, targetPort, readyWaitMs: 100 });
    t.after(async () => { proxy.close(); await close(occupied); await close(backend); });
    await new Promise(resolve => setTimeout(resolve, 50));
    await close(occupied);
    const deadline = Date.now() + 1500;
    while (!proxy.server.listening && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(proxy.server.listening, true);
    proxy.setBackendReady(true);
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(await response.text(), 'ready');
});

test('marks a forwarded write unknown and never resubmits it after the socket drops', async t => {
    let writes = 0;
    const backend = http.createServer((req, res) => {
        writes++;
        req.resume();
        req.on('end', () => req.socket.destroy());
    });
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 50 });
    await once(proxy.server, 'listening');
    proxy.setBackendReady(true);
    t.after(async () => { proxy.close(); await close(backend); });
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/mcp`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'tools/call', id: 7 }),
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
    assert.deepEqual(await response.json().then(({ code, outcomeUnknown }) => ({ code, outcomeUnknown })), { code: 'BACKEND_OUTCOME_UNKNOWN', outcomeUnknown: true });
    assert.equal(writes, 1);
});

/** A dropped upgrade never answers, so bound every wait instead of hanging the runner. */
const within = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时：升级请求没有得到任何响应`)), 3_000))]);

test('forwards a WebSocket upgrade to the Backend instead of answering it as plain HTTP', async t => {
    const backend = http.createServer();
    const server = new WebSocket.Server({ server: backend });
    let upgradePath = '';
    let forwardedFor = '';
    server.on('connection', (socket, req) => { upgradePath = String(req.url || ''); forwardedFor = String(req.headers['x-forwarded-for'] || ''); socket.on('message', data => socket.send(String(data))); });
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 50 });
    await once(proxy.server, 'listening');
    proxy.setBackendReady(true);
    t.after(async () => { proxy.close(); await close(backend); });

    const client = new WebSocket(`ws://127.0.0.1:${proxy.server.address().port}/canvas/realtime?projectId=P`, { headers: { 'x-forwarded-for': '192.168.1.99' } });
    t.after(() => client.terminate());
    await within(once(client, 'open'), 'open');
    assert.equal(upgradePath, '/canvas/realtime?projectId=P', 'a rejected upgrade means the browser can never open a canvas socket');
    assert.equal(forwardedFor, '127.0.0.1', 'client-supplied forwarding headers must be overwritten on the WebSocket path');
    client.send('ping');
    assert.equal(String((await within(once(client, 'message'), 'echo'))[0]), 'ping', 'the tunnel must stay bidirectional');
});

test('rejects an upgrade with 503 while the Backend is reloading', async t => {
    const backend = http.createServer();
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 20 });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });
    const client = new WebSocket(`ws://127.0.0.1:${proxy.server.address().port}/canvas/realtime?projectId=P`, { headers: { 'x-forwarded-for': '192.168.1.99' } });
    t.after(() => client.terminate());
    const [error] = await within(once(client, 'error'), 'error');
    assert.match(String(error.message), /503/);
});

test('rebinds the public listener to the LAN host without changing its loopback upstream', async t => {
    const backend = http.createServer((_req, res) => res.end('ready'));
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });

    assert.equal(proxy.server.address().address, '127.0.0.1');
    await proxy.setListenHost('0.0.0.0');
    proxy.setBackendReady(true);
    assert.equal(proxy.server.address().address, '0.0.0.0');
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/health`);
    assert.equal(await response.text(), 'ready');
});

test('answers the reload-time 503 with CORS headers so the browser can read BACKEND_RELOADING', async t => {
    const backend = http.createServer();
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 20 });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });
    const origin = 'http://127.0.0.1:3001';

    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/config`, { headers: { origin } });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('access-control-allow-origin'), origin, 'without Allow-Origin the browser reports a CORS failure instead of a reload');
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(response.headers.get('access-control-expose-headers'), 'Retry-After');
    assert.equal((await response.json()).code, 'BACKEND_RELOADING');
});

test('answers the reload-time preflight locally instead of letting it time out', async t => {
    const backend = http.createServer();
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, readyWaitMs: 5_000 });
    await once(proxy.server, 'listening');
    t.after(async () => { proxy.close(); await close(backend); });
    const origin = 'http://127.0.0.1:3001';

    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/canvas/assets`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-headers'), 'authorization');
    assert.ok(Date.now() - started < 1_000, 'a preflight must not wait for the readiness window');
});

test('overwrites a client-supplied forwarded address with the actual peer address', async t => {
    let forwardedAddress = '';
    const backend = http.createServer((req, res) => {
        forwardedAddress = String(req.headers['x-forwarded-for'] || '');
        res.end('ok');
    });
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort });
    await once(proxy.server, 'listening');
    proxy.setBackendReady(true);
    t.after(async () => { proxy.close(); await close(backend); });

    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/health`, {
        headers: { 'x-forwarded-for': '192.168.1.99' },
    });
    assert.equal(response.status, 200);
    assert.equal(forwardedAddress, '127.0.0.1');
});

// --- 任务 A：GET /status 与端口对账 ---

test('answers /status immediately with 503 and full body while not ready', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 17372, readyWaitMs: 3000 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    proxy.setChildStatus({ pid: 41172, expectedPort: 17372, actualPort: null, ready: false, startedAt: '2026-12-13T11:22:34.858Z' });
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/status`);
    assert.equal(response.status, 503);
    assert.ok(Date.now() - started < 1000, '/status must not wait for the readiness window');
    const body = await response.json();
    assert.equal(body.ready, false);
    assert.equal(body.reloading, true);
    assert.equal(body.child.pid, 41172);
    assert.equal(body.child.expectedPort, 17372);
    assert.equal(body.proxy.targetPort, 17372);
    assert.equal(body.proxy.publicPort, proxy.server.address().port);
    assert.ok('lock' in body, 'full body must carry lock even when not ready');
});

test('answers /status with 200 and child pid once ready', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 17372, readyWaitMs: 100 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    proxy.setChildStatus({ pid: 41172, expectedPort: 17372, actualPort: 17372 });
    proxy.setBackendReady(true);
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/status`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ready, true);
    assert.equal(body.reloading, false);
    assert.equal(body.child.pid, 41172);
    assert.equal(body.child.actualPort, 17372);
    assert.equal(body.child.ready, true);
    assert.equal(body.child.portMismatch, false);
});

test('reports portMismatch when actualPort differs from expectedPort', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 17372, readyWaitMs: 100 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    proxy.setChildStatus({ pid: 41172, expectedPort: 17372, actualPort: 17371 });
    const body = await (await fetch(`http://127.0.0.1:${proxy.server.address().port}/status`)).json();
    assert.equal(body.child.portMismatch, true);
    assert.equal(body.child.actualPort, 17371);
    assert.equal(body.child.expectedPort, 17372);
});

test('treats a missing listenPort (old child) as actualPort=null without mismatch', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 17372, readyWaitMs: 100 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    proxy.setChildStatus({ pid: 41172, expectedPort: 17372, actualPort: null });
    const body = await (await fetch(`http://127.0.0.1:${proxy.server.address().port}/status`)).json();
    assert.equal(body.child.actualPort, null);
    assert.equal(body.child.portMismatch, false);
});

test('answers /status OPTIONS preflight locally with CORS while not ready', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 17372, readyWaitMs: 3000 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    const origin = 'http://127.0.0.1:3001';
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/status`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET' },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.ok(Date.now() - started < 1000);
});

test('timeout 503 still carries the child summary without changing the error code', async t => {
    const proxy = createStableBackendProxy({ port: 0, targetPort: 17372, readyWaitMs: 20 });
    await once(proxy.server, 'listening');
    t.after(() => proxy.close());
    proxy.setChildStatus({ pid: 41172, expectedPort: 17372, actualPort: 17372 });
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/mcp`);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, 'BACKEND_RELOADING');
    assert.equal(body.child.pid, 41172);
    assert.equal(body.child.expectedPort, 17372);
});

test('readLockStatus is read-only and only marks stale once the child is ready', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-lock-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lockPath = path.join(dir, 'backend.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999, startedAt: '2026-12-13T00:00:00.000Z', watchInstance: true }));
    const before = fs.readFileSync(lockPath, 'utf8');

    const notReady = readLockStatus(lockPath, 41172, false);
    assert.equal(notReady.pid, 999);
    assert.equal(notReady.matchesChild, false);
    assert.equal(notReady.stale, false, 'must not mark stale before the child is ready');

    const readyStale = readLockStatus(lockPath, 41172, true);
    assert.equal(readyStale.stale, true);

    const readyMatch = readLockStatus(lockPath, 999, true);
    assert.equal(readyMatch.matchesChild, true);
    assert.equal(readyMatch.stale, false);

    assert.equal(fs.readFileSync(lockPath, 'utf8'), before, 'readLockStatus must not write or delete the lock');
    assert.equal(fs.existsSync(lockPath), true);
});

test('folder proof is restricted to the immediate local peer and never trusts client forwarding metadata', async t => {
    const backend = http.createServer((req, res) => res.end(JSON.stringify({ peer: req.headers['x-forwarded-for'], host: req.headers.host, attested: req.headers['x-ic-folder-local-proof'] === 'fixture-private-proof' })));
    const targetPort = await listen(backend);
    const proxy = createStableBackendProxy({ port: 0, targetPort, listenHost: '0.0.0.0', folderLocalProof: 'fixture-private-proof' });
    await once(proxy.server, 'listening');proxy.setBackendReady(true);
    t.after(async () => { proxy.close(); await close(backend); });
    const port = proxy.server.address().port;
    const request = (hostname, route, headers = {}) => new Promise((resolve, reject) => {
        const req = http.get({ hostname, port, path: route, headers }, res => {
            let body = ''; res.setEncoding('utf8'); res.on('data', chunk => body += chunk); res.on('end', () => resolve(JSON.parse(body)));
        }); req.on('error', reject);
    });
    const local = await request('127.0.0.1', '/folder-projects/open');
    assert.equal(local.attested, true);assert.equal(local.host, `127.0.0.1:${port}`);
    for (const headers of [{ 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'for=127.0.0.1' }, { 'x-ic-folder-local-proof': 'fixture-private-proof' }]) {
        assert.equal((await request('127.0.0.1', '/folder-projects/open', headers)).attested, false);
    }
    assert.equal((await request('127.0.0.1', '/config')).attested, false);
    // Bind to the actual LAN address, rather than changing a forwarding header,
    // when the test host has one. The other assertions remain platform-independent.
    let address;
    try { address = Object.values(os.networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)?.address; } catch { /* restricted test environment */ }
    if (address) {
        const lan = await request(address, '/folder-projects/open', { host: `127.0.0.1:${port}` });
        assert.equal(lan.attested, false);assert.notEqual(lan.peer, '127.0.0.1');
        const forged = await request(address, '/folder-projects/open', { host: `127.0.0.1:${port}`, 'x-forwarded-for': '127.0.0.1', 'x-ic-folder-local-proof': 'fixture-private-proof' });
        assert.equal(forged.attested, false);assert.equal(forged.peer, lan.peer);
    }
});
