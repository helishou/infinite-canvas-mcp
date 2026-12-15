import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { WorkflowCatalog } from "./workflow-catalog.js";

async function harness(t: TestContext) {
    const requests: string[] = [];
    let failList = false;
    let listTitle = "Sample";
    const server = createServer((request, response) => {
        requests.push(request.url ?? "");
        response.setHeader("content-type", "application/json");
        if (request.url === "/health") {
            response.end("{}");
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
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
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
    const clients = [h.catalog.refresh(), ...Array.from({ length: 24 }, () => h.catalog.list())];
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
