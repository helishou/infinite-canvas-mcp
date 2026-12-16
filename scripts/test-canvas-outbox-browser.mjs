// Run from the repository root: node scripts/test-canvas-outbox-browser.mjs
// Uses the built shared workspace packages, an in-memory SQLite DB and a fresh browser context.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";

const entry = `
    import localforage from "localforage";
    import { initializeCanvasDraftSession, getCanvasDraftSessionId } from "./src/lib/canvas/canvas-draft-session";
    await initializeCanvasDraftSession();
    const owner = getCanvasDraftSessionId();
    const create = localforage.createInstance.bind(localforage);
    const outbox = create({ name: "infinite-canvas-command-outbox", storeName: "commands" });
    const cache = create({ name: "infinite-canvas-project-cache" });
    async function records() {
        const commands = [];
        await outbox.iterate(command => { if (command.ownerId === owner) commands.push(command); });
        return { commands, snapshots: (await cache.keys()).filter(key => JSON.parse(key)[1] === owner) };
    }
    if (location.pathname === "/drop" && !sessionStorage.getItem("dropped")) {
        sessionStorage.setItem("dropped", "1");
        // Delay only the disposable snapshot. The real outbox must still reach IndexedDB.
        localforage.createInstance = options => {
            const store = create(options);
            if (options.name !== "infinite-canvas-project-cache") return store;
            return { iterate: store.iterate.bind(store), setItem: () => new Promise(() => {}) };
        };
        const send = window.fetch.bind(window);
        let sent = false;
        window.fetch = async (input, init) => {
            if (init?.method !== "POST" || !new URL(input).pathname.endsWith("/ops")) return send(input, init);
            if (!sent) {
                sent = true;
                const response = await send(input, init);
                window.committed = (await response.json()).revision;
            }
            throw new TypeError("Injected response loss after commit");
        };
    }
    const { useBackendStore } = await import("./src/stores/use-backend-store");
    useBackendStore.setState({ connected: true });
    const canvas = await import("./src/stores/canvas/use-canvas-store");
    await canvas.hydrateCanvasProjects();
    window.probe = { owner, records, canvas, state: canvas.useCanvasStore.getState };
`;
const bundle = await build({
    stdin: { contents: entry, resolveDir: resolve("web") },
    tsconfig: "web/tsconfig.json", write: false, format: "esm", bundle: true, target: "es2022",
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"', __APP_VERSION__: '"test"', __APP_RELEASES__: "[]" },
    loader: { ".css": "empty" },
});
const directory = mkdtempSync(join(tmpdir(), "canvas-outbox-"));
process.env.INFINITE_CANVAS_DATA_DIR = directory;
process.env.INFINITE_CANVAS_MEDIA_DIR = join(directory, "media");
const backendRequire = createRequire(new URL("../backend/package.json", import.meta.url));
backendRequire("tsx/esm/api").register();
const { BackendDatabase } = await import("../backend/src/db.ts");
const { startServer } = await import("../backend/src/server.ts");
const db = new BackendDatabase(":memory:");
const config = { url: "http://127.0.0.1", token: randomUUID(), port: 0, origins: [] };
const { app, events } = startServer(db, config, {
    devReloadMiddleware(req, res, next) {
        if (req.path === "/drop" || req.path === "/peer") return res.type("html").send('<!doctype html><script type="module" src="/probe.js"></script>');
        if (req.path === "/probe.js") return res.type("js").send(bundle.outputFiles[0].text);
        next();
    },
});
const server = app.listen(0, "127.0.0.1");
let browser;
try {
    await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    const url = "http://127.0.0.1:" + server.address().port;
    config.origins.push(url);
    const id = "outbox-reload";
    const node = { id: "a", type: "text", title: "original", position: { x: 0, y: 0 }, width: 300, height: 150, metadata: { content: "kept" } };
    db.createCanvasProject({ id, title: "canvas", nodes: [node, { ...node, id: "b", title: "untouched" }], connections: [], revision: 0 });

    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const context = await browser.newContext();
    await context.addInitScript(connection => sessionStorage.setItem("backend-connection", JSON.stringify(connection)), { url, token: config.token });
    await context.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const requests = [];
    const open = async path => {
        const page = await context.newPage();
        page.on("request", request => {
            if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/ops")) requests.push(request.postDataJSON());
        });
        await page.goto(url + path);
        await page.waitForFunction(() => Boolean(window.probe));
        await page.evaluate(id => window.probe.canvas.ensureCanvasProjectLoaded(id), id);
        return page;
    };
    const a = await open("/drop");
    const b = await open("/peer");
    const owner = await a.evaluate(() => window.probe.owner);
    assert.notEqual(await b.evaluate(() => window.probe.owner), owner);
    await a.evaluate(async id => {
        const { state, canvas } = window.probe;
        state().applyCanvasOperations(id, [{ type: "update_node", id: "a", patch: { title: "first" } }]);
        await canvas.flushCanvasSyncNow();
        state().applyCanvasOperations(id, [{ type: "update_node", id: "a", patch: { width: 480 } }]);
    }, id);
    await a.waitForFunction(async () => (await window.probe.records()).commands.length === 2);
    assert.equal(await a.evaluate(() => window.committed), 1);
    const before = await a.evaluate(() => window.probe.records());
    assert.equal(before.snapshots.length, 0);
    assert.equal(before.commands.find(command => command.baseRevision !== undefined).baseRevision, 0);

    await b.evaluate(async id => {
        window.probe.state().renameProject(id, "another tab");
        await window.probe.canvas.flushCanvasSyncNow();
    }, id);
    assert.equal(db.getCanvasProject(id).revision, 2);
    await a.reload();
    await a.waitForFunction(() => Boolean(window.probe));
    assert.equal(await a.evaluate(() => window.probe.owner), owner);
    const result = await a.evaluate(async id => {
        const { state, canvas, records } = window.probe;
        await canvas.flushCanvasSyncNow();
        await canvas.flushCanvasSyncNow();
        const project = state().openProject(id);
        return {
            title: project?.title, revision: project?.revision, acknowledged: canvas.getCanvasAcknowledgedRevision(id),
            nodes: project?.nodes.map(node => [node.id, node.title, node.width]), pending: (await records()).commands.length,
        };
    }, id);
    const saved = db.getCanvasProject(id);
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[0], requests[2], "replay must preserve the complete envelope");
    assert.equal(requests[3].baseRevision, 2);
    assert.equal(db.readCanvasChanges(id, 0).commits.length, 3);
    const nodes = [["a", "first", 480], ["b", "untouched", 300]];
    assert.equal(saved.title, "another tab");
    assert.equal(saved.revision, 3);
    assert.deepEqual(saved.nodes.map(node => [node.id, node.title, node.width]), nodes);
    assert.deepEqual(result, { title: saved.title, revision: 3, acknowledged: 3, nodes, pending: 0 });

    const delta = events.since().find(event => event.type === "canvas.updated" && event.entityId === id && event.revision === 3);
    assert.ok(delta);
    const peer = await b.evaluate(({ id, delta }) => {
        const { state, canvas } = window.probe;
        canvas.applyBackendCanvasEvent(delta);
        const first = state().openProject(id);
        canvas.applyBackendCanvasEvent(delta);
        const second = state().openProject(id);
        return { revision: second.revision, stable: first === second, nodes: second.nodes.map(node => [node.id, node.title, node.width]) };
    }, { id, delta });
    assert.deepEqual(peer, { revision: 3, stable: true, nodes });
    console.log("PASS: IndexedDB recovery, two tabs, four ops requests, three SQLite commits, duplicate peer delta ignored");
} finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(directory, { recursive: true, force: true });
}
