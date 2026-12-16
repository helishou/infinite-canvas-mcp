import assert from "node:assert/strict";
import test from "node:test";
import localforage from "localforage";

const buckets = new Map<string, Map<string, any>>();
localforage.createInstance = (({ name }: { name: string }) => {
    const bucket = buckets.get(name) || new Map();
    buckets.set(name, bucket);
    return {
        getItem: async (key: string) => bucket.get(key) ?? null,
        setItem: async (key: string, value: any) => { bucket.set(key, structuredClone(value)); return value; },
        removeItem: async (key: string) => { bucket.delete(key); },
        iterate: async (visit: (value: any, key: string) => void) => bucket.forEach(visit),
    };
}) as any;
const { getBackendUrl, getCanvasDraftSessionId } = await import("../../services/backend-api");
const cacheKey = (id: string) => JSON.stringify([getBackendUrl(), getCanvasDraftSessionId(), id]);
const shape = (id: string, revision: number) => ({
    id, revision, title: `画布 ${id}`, createdAt: "2026-01-01", updatedAt: "2026-01-01",
    nodes: [{ id: "h3", type: "minimax-h3:video", title: "H3", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { segments: [{ id: "clip", duration: 5 }] } }],
    connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false, globalPrompt: "", viewport: { x: 0, y: 0, k: 1 },
}) as any;
const healthy = shape("flush-healthy", 1);
const broken = shape("flush-broken", 1);
// 列表首次读取失败：模拟启动瞬间后端抖动 / 未连上，hydration 从未成功过一次。
let failList = true;
globalThis.fetch = (async (input: any) => {
    const path = new URL(String(input)).pathname;
    if (path === "/canvas/projects" && failList) return Response.json({ error: "后端抖动" }, { status: 500 });
    if (path === "/canvas/folders") return Response.json({ ok: true, folders: [] });
    if (path === "/canvas/projects") return Response.json({
        ok: true,
        projects: [healthy, { ...broken, revision: 2 }].map((project) => ({ ...project, nodes: undefined, connections: undefined, nodeCount: 1, connectionCount: 0 })),
    });
    // 单个画布详情读取失败：不能让整页 hydration 陪葬。
    if (path === "/canvas/projects/flush-broken") return Response.json({ error: "详情读取失败" }, { status: 500 });
    return Response.json({ ok: true, project: healthy });
}) as typeof fetch;
const { useCanvasStore, hydrateCanvasProjects, flushCanvasProjectBeforeGeneration } = await import("./use-canvas-store");
const { useBackendStore } = await import("../use-backend-store");

test("首次同步失败后，生成入口补一次 hydration，而不是永久报画布未加载", async () => {
    try {
        useBackendStore.setState({ connected: true });
        await hydrateCanvasProjects();
        assert.equal(useCanvasStore.getState().projects.some((item) => item.id === healthy.id), false);
        // 旧行为：hydration 是一次性开关，这里会永久抛「画布尚未完成加载，请稍后再生成」。
        failList = false;
        await flushCanvasProjectBeforeGeneration(healthy.id);
        assert.equal(useCanvasStore.getState().projects.find((item) => item.id === healthy.id)?.summary?.nodeCount, 1);
    } finally { useBackendStore.setState({ connected: false }); }
});

test("单个画布详情读取失败不阻断整页同步，其他画布仍可提交生成", async () => {
    buckets.set("infinite-canvas-project-cache", new Map([[cacheKey(broken.id), { project: broken, base: broken, queueVersion: 2 }]]));
    try {
        useBackendStore.setState({ connected: true });
        const fresh = await import("./use-canvas-store?project-failure=" + Date.now()) as typeof import("./use-canvas-store");
        await fresh.hydrateCanvasProjects();
        await fresh.flushCanvasProjectBeforeGeneration(healthy.id);
        const projects = fresh.useCanvasStore.getState().projects;
        assert.equal(projects.find((item) => item.id === healthy.id)?.summary?.nodeCount, 1);
        assert.equal(projects.find((item) => item.id === broken.id)?.nodes.length, 1, "详情失败的画布应保留本地副本");
    } finally {
        useBackendStore.setState({ connected: false });
        buckets.get("infinite-canvas-project-cache")!.delete(cacheKey(broken.id));
    }
});

async function recoverColdStore(outbox: Map<string, unknown>, backend: typeof fetch, cache = new Map<string, unknown>()) {
    buckets.set("infinite-canvas-command-outbox", outbox);
    buckets.set("infinite-canvas-project-cache", cache);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.startsWith("/canvas/draft-sessions/")) return Promise.resolve(Response.json({ lease: { owned: true, expiresAt: Date.now() + 60_000 } }));
        if (path === "/canvas/folders") return Promise.resolve(Response.json({ folders: [] }));
        return backend(input, init);
    };
    try {
        useBackendStore.setState({ connected: true });
        const fresh = await import("./use-canvas-store?cold=" + [...outbox.keys()][0]) as typeof import("./use-canvas-store");
        await fresh.hydrateCanvasProjects();
        await fresh.flushCanvasSyncNow();
        await fresh.flushCanvasSyncNow();
        return fresh;
    } finally {
        useBackendStore.setState({ connected: false });
        globalThis.fetch = originalFetch;
    }
}

for (const snapshot of ["缺失", "摘要", "旧详情"]) test(`丢回执、缓存为${snapshot}：冷启动按原信封确认，接入另一窗口的新版本再发送后续操作`, async () => {
    const { buildCanvasConflictBaseline } = await import("../../lib/canvas/canvas-conflict-baseline");
    const project = shape("receipt-" + snapshot, 3);
    const cache = new Map();
    const summary = { ...project, nodes: [], summary: { nodeCount: 1, connectionCount: 0 } };
    const base = snapshot === "摘要" ? summary : project;
    if (snapshot !== "缺失") cache.set(cacheKey(project.id), { project: base, base, queueVersion: 2 });
    const tail = "tail-" + snapshot;
    const first = [{ type: "update_node", id: "h3", patch: { title: "已提交" } }];
    const second = [{ type: "update_node", id: "h3", patch: { width: 480 } }];
    const receipt = { ...project, revision: 4, nodes: [{ ...project.nodes[0], title: "已提交" }] };
    const remote = { ...receipt, revision: 5, title: "另一窗口" };
    const identity = { projectId: project.id, ownerId: getCanvasDraftSessionId(), backend: getBackendUrl(), source: { clientId: "browser:original", kind: "browser", label: "原窗口" } };
    const outbox = new Map([
        [tail, { ...identity, operationId: tail, order: 2, base: buildCanvasConflictBaseline(receipt, second), operations: second }],
        ["head", { ...identity, operationId: "head", order: 1, base: buildCanvasConflictBaseline(project, first), baseRevision: 3, operations: first }],
    ]);
    const sent: unknown[] = [];
    const details: string[] = [];
    const fresh = await recoverColdStore(outbox, async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/canvas/projects") return Response.json({ projects: [remote, healthy] });
        if (path === "/canvas/projects/" + encodeURIComponent(project.id) + "/ops") {
            const envelope = JSON.parse(String(init?.body));
            sent.push(envelope);
            const committed = envelope.operationId === "head" ? receipt : { ...remote, revision: 6, nodes: [{ ...remote.nodes[0], width: 480 }] };
            return Response.json({ ok: true, project: committed, revision: committed.revision, operationId: envelope.operationId });
        }
        details.push(path);
        return Response.json({ ok: true, project: remote });
    }, cache);
    assert.deepEqual(sent, [
        { operationId: "head", baseRevision: 3, operations: first, source: identity.source },
        { operationId: tail, baseRevision: 5, operations: second, source: identity.source },
    ]);
    assert.deepEqual(details, ["/canvas/projects/" + encodeURIComponent(project.id)], "只读待恢复项目，不触发整库加载");
    assert.equal(outbox.size, 0);
    const restored = fresh.useCanvasStore.getState().openProject(project.id);
    assert.equal(restored?.title, remote.title);
    assert.equal(restored?.nodes[0].title, "已提交");
    assert.equal(restored?.nodes[0].width, 480);
    assert.equal(fresh.getCanvasAcknowledgedRevision(project.id), 6);
});

test("新画布首条命令早于快照落盘：恢复种子不能充当已确认版本或触发远端删除冲突", async () => {
    const seed = shape("creation-no-cache", 0);
    delete seed.revision;
    const operations = [{ type: "update_project", patch: { title: "编辑后" } }];
    const command = { projectId: seed.id, operationId: "create-edit", ownerId: getCanvasDraftSessionId(), backend: getBackendUrl(), order: 1, base: seed, operations };
    const outbox = new Map([[command.operationId, command]]);
    const writes: any[] = [];
    const fresh = await recoverColdStore(outbox, async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/canvas/projects" && init?.method === "GET") return Response.json({ projects: [] });
        if (init?.method === "GET") return Response.json({ error: "不存在" }, { status: 404 });
        writes.push(JSON.parse(String(init?.body)));
        if (path === "/canvas/projects") return Response.json({ project: { ...seed, revision: 0 }, created: true });
        return Response.json({ project: { ...seed, revision: 1, title: "编辑后" }, revision: 1, operationId: command.operationId });
    });
    assert.equal(fresh.useCanvasStore.getState().canvasConflicts[seed.id], undefined);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], seed);
    assert.equal(writes[1].operationId, command.operationId);
    assert.equal(writes[1].baseRevision, 0);
    assert.deepEqual(writes[1].operations, operations);
    assert.equal(outbox.size, 0);
    assert.equal(fresh.getCanvasAcknowledgedRevision(seed.id), 1);
});

test("仅有作用域命令而详情读取失败时保留原命令，不创建假画布或提交更新", async () => {
    const { buildCanvasConflictBaseline } = await import("../../lib/canvas/canvas-conflict-baseline");
    const project = shape("no-owner-detail", 2);
    const operations = [{ type: "update_node", id: "h3", patch: { title: "保留草稿" } }];
    const command = {
        projectId: project.id, operationId: "no-owner", ownerId: getCanvasDraftSessionId(), backend: getBackendUrl(),
        order: 1, base: buildCanvasConflictBaseline(project, operations), operations, baseRevision: 2,
    };
    const outbox = new Map([[command.operationId, structuredClone(command)]]);
    const writes: string[] = [];
    let reads = 0;
    const fresh = await recoverColdStore(outbox, async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (init?.method !== "GET") writes.push(path);
        if (path === "/canvas/projects") return Response.json({ projects: [] });
        if (++reads === 1) return Response.json({ error: "不存在" }, { status: 404 });
        return Response.json({ project: healthy }); // 不是目标画布
    });
    assert.equal(reads, 2);
    assert.deepEqual(writes, []);
    assert.deepEqual(outbox.get(command.operationId), command);
    assert.deepEqual(fresh.useCanvasStore.getState().projects, []);
});

test("旧摘要不能把未发送的 H3 编辑误判为删除冲突", async () => {
    const { buildCanvasConflictBaseline } = await import("../../lib/canvas/canvas-conflict-baseline");
    const project = shape("summary-h3", 2);
    const summary = { ...project, revision: 1, nodes: [], summary: { nodeCount: 1, connectionCount: 0 } };
    const operations = [{ type: "update_h3_segment", nodeId: "h3", segmentId: "clip", patch: { duration: 6 } }];
    const command = {
        projectId: project.id, operationId: "summary-h3", ownerId: getCanvasDraftSessionId(), backend: getBackendUrl(),
        order: 1, base: buildCanvasConflictBaseline(project, operations), operations,
    };
    const outbox = new Map([[command.operationId, command]]);
    const sent: string[] = [];
    const fresh = await recoverColdStore(outbox, async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/canvas/projects") return Response.json({ projects: [project] });
        if (path.endsWith("/ops")) {
            sent.push(JSON.parse(String(init?.body)).operationId);
            const saved = structuredClone(project);
            saved.nodes[0].metadata.segments[0].duration = 6;
            saved.revision = 3;
            return Response.json({ project: saved, revision: 3, operationId: command.operationId });
        }
        return Response.json({ project });
    }, new Map([[cacheKey(project.id), { project: summary, base: summary, queueVersion: 2 }]]));
    assert.deepEqual(sent, [command.operationId]);
    assert.equal(outbox.size, 0);
    assert.equal(fresh.useCanvasStore.getState().canvasConflicts[project.id], undefined);
    assert.equal(fresh.getCanvasAcknowledgedRevision(project.id), 3);
});
