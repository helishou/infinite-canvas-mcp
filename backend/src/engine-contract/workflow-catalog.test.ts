import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import test, { type TestContext } from "node:test";
import { WorkflowCatalog } from "./workflow-catalog.js";

async function harness(t: TestContext, handle?: RequestListener) {
    const requests: string[] = [];
    let failList = false;
    let listTitle = "Sample";
    const server = createServer((request, response) => {
        requests.push(request.url ?? "");
        response.setHeader("content-type", "application/json");
        if (request.url === "/health") {
            response.end("{}");
        } else if (handle) {
            handle(request, response);
        } else if (request.url === "/api/workflows") {
            response.statusCode = failList ? 503 : 200;
            response.end(JSON.stringify(failList ? { error: "temporary catalog failure" } : {
                data: [{ name: "sample.json", title: listTitle, config: { fields: [] } }],
            }));
        } else {
            response.end(JSON.stringify({ workflow: {}, config: { fields: [] } }));
        }
    });
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    t.after(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
        catalog: new WorkflowCatalog(() => [{ baseUrl: `http://127.0.0.1:${address.port}` }]),
        requests,
        setFailure(value: boolean) { failList = value; },
        setTitle(value: string) { listTitle = value; },
    };
}

test("the workspace and its background readers share the same cold workflow list and engine check", async (t) => {
    const h = await harness(t);
    const clients = [h.catalog.refresh(), ...Array.from({ length: 24 }, () => h.catalog.list())] as const;
    assert.equal(h.catalog.getConfig("sample.json"), null);
    const [, ...snapshots] = await Promise.all(clients);
    assert.equal(h.requests.length, 2, "one request for engine discovery and one for the catalog");
    assert.deepEqual(h.requests, ["/health", "/api/workflows"]);
    assert.ok(snapshots.every((list) => list[0]?.name === "sample.json"));
    assert.deepEqual(h.catalog.getConfig("sample.json"), { fields: [] });
});

test("one engine check also serves concurrent detail and list requests", async (t) => {
    const h = await harness(t);
    const [list, detail] = await Promise.all([h.catalog.list(), h.catalog.get("sample.json")]);
    assert.equal(list[0]?.name, "sample.json");
    assert.deepEqual(detail.workflow, {});
    assert.deepEqual(h.requests.toSorted(), ["/api/workflows", "/api/workflows/sample.json", "/health"]);
});

test("a failed lookup releases all waiting callers and the next list fetches current metadata", async (t) => {
    const h = await harness(t);
    h.setFailure(true);
    const results = await Promise.allSettled([h.catalog.list(), h.catalog.list(), h.catalog.refresh()]);
    assert.ok(results.every((result) => result.status === "rejected" && /temporary catalog failure/.test(String(result.reason))));
    assert.deepEqual(h.requests, ["/health", "/api/workflows"]);
    h.setFailure(false);
    assert.equal((await h.catalog.list())[0]?.title, "Sample");
    h.setTitle("New title");
    assert.equal((await h.catalog.list())[0]?.title, "New title");
    assert.deepEqual(h.requests, ["/health", "/api/workflows", "/api/workflows", "/api/workflows"]);
});

test("a pre-save list cannot restore local mappings over a confirmed cloud binding", async (t) => {
    const name = "sample.json";
    const old = { title: "Sample", backend: "", operation: "", description: "", fields: [], outputNodes: ["3"], runTarget: "local" as const };
    const saved = {
        ...old, runTarget: "cloud" as const, runningHubProfileId: "fixture",
        fields: [{ id: "image", type: "image" as const, node: "7", input: "image", name: "Image" }], outputNodes: ["9"],
    };
    const first = Promise.withResolvers<() => void>();
    let listed = 0;
    const h = await harness(t, (request, response) => {
        if (request.method === "PUT") {
            response.end(JSON.stringify({ config: saved }));
        } else if (++listed === 1) {
            first.resolve(() => response.end(JSON.stringify({ data: [{ name, config: old }] })));
        } else {
            response.end(JSON.stringify({ data: [{ name, config: saved }] }));
        }
    });

    const beforeSave = h.catalog.list();
    const release = await first.promise;
    await h.catalog.saveConfig(name, saved);
    const afterSave = Array.from({ length: 24 }, () => h.catalog.list());
    release();
    const snapshots = await Promise.all([beforeSave, ...afterSave]);
    assert.deepEqual(h.catalog.getConfig(name), saved);
    assert.ok(snapshots.every(items => items[0].config.runTarget === "cloud" && items[0].config.outputNodes?.[0] === "9"));
    assert.deepEqual(h.catalog.getFieldDefinitionsByIds(["image"]), [{ ...saved.fields[0], sourceWorkflow: name }]);
    assert.equal(listed, 2, "the 24 post-save callers should share just one fresh read");
});

test("rejected writes preserve the current read; late reads reuse even a completed post-delete result", { timeout: 10_000 }, async (t) => {
    const name = "sample.json";
    const item = { name, title: "Example", config: { title: "Example", fields: [{ id: "image" }] } };
    const first = Promise.withResolvers<() => void>();
    const second = Promise.withResolvers<() => void>();
    let listed = 0;
    let deleted = false;
    const h = await harness(t, (request, response) => {
        if (request.method === "PUT") {
            response.statusCode = 409;
            response.end('{"error":"rejected change"}');
        } else if (request.method === "DELETE") {
            deleted = true;
            response.end('{"ok":true}');
        } else {
            const value = JSON.stringify({ data: deleted ? [] : [item] });
            ++listed;
            if (listed === 1) first.resolve(() => response.end(value));
            else if (listed === 2) second.resolve(() => response.end(value));
            else response.end(value);
        }
    });

    const beforeReject = h.catalog.list();
    const releaseFirst = await first.promise;
    await assert.rejects(h.catalog.renameTitle(name, "Denied"), /rejected change/);
    const sameRead = h.catalog.list();
    releaseFirst();
    assert.deepEqual(await Promise.all([beforeReject, sameRead]), [[item], [item]]);
    assert.equal(listed, 1);

    const beforeDelete = h.catalog.list();
    const releaseSecond = await second.promise;
    await h.catalog.delete(name);
    assert.equal(h.catalog.getConfig(name), null);
    assert.deepEqual(await h.catalog.list(), []);
    releaseSecond();
    assert.deepEqual(await beforeDelete, []);
    assert.equal(h.catalog.getConfig(name), null);
    assert.deepEqual(h.catalog.getFieldDefinitionsByIds(["image"]), []);
    assert.equal(listed, 3);
});

test("an overlapping package import reads the engine's inherited fields, not the submitted or old config", async (t) => {
    const name = "custom/sample.json";
    const first = Promise.withResolvers<() => void>();
    const inherited = { title: "Sample", fields: [{ id: "inherited" }] };
    let listed = 0;
    const h = await harness(t, (request, response) => {
        if (request.method === "POST") response.end(JSON.stringify({ name }));
        else if (++listed === 1) first.resolve(() => response.end(JSON.stringify({ data: [] })));
        else response.end(JSON.stringify({ data: [{ name, config: inherited }] }));
    });
    const before = h.catalog.list();
    const release = await first.promise;
    await h.catalog.importPackage(name, { config: { fields: [{ id: "submitted" }] } });
    release();
    assert.deepEqual((await before)[0].config, inherited);
    assert.deepEqual(h.catalog.getConfig(name), inherited);
    assert.equal(listed, 2);
});
