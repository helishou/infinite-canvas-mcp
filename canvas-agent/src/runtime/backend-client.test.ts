import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BackendClient, BackendClientError } from "./backend-client.js";
import { createBackendClient } from "./comfy-client.js";
import { productionContractQuerySchema } from "../drama/production-contract.js";

const client = new BackendClient("http://backend.test", "test-token");

test("API authentication leaves strict production queries clean and preserves JSON requests", async () => {
  const requests: string[] = [];
  await withFetch(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer test-token");
    assert.equal(url.searchParams.has("token"), false);
    requests.push(url.pathname);
    if (init?.method === "GET") {
      productionContractQuerySchema.parse(Object.fromEntries(url.searchParams));
    } else {
      assert.equal(headers.get("content-type"), "application/json");
      assert.deepEqual(JSON.parse(String(init?.body)), { value: 1 });
    }
    return Response.json({ ok: true });
  }, async () => {
    await client.get("/production/contract?");
    await client.get("/production/contract?runtimeId=pinned&operationType=set_settings");
    await client.post("/example", { value: 1 });
  });
  assert.equal(requests.length, 3);
});

test("production rejection diagnostics and concrete next actions survive HTTP transport", async () => {
  const diagnostic = { code: "TARGET_AWAITING_REVIEW", path: "request.targets", message: "Review the original result", severity: "error", blockingRun: { runId: "original", status: "awaiting_review", taskIds: ["task"] } };
  const nextAction = { action: "review", message: "Read the original run", tool: "production_get_batch", input: { kind: "episode", id: "episode", runId: "original" } };
  await withFetch(async () => new Response(JSON.stringify({ code: diagnostic.code, error: diagnostic.message, diagnostics: [diagnostic], nextActions: [nextAction] }), { status: 400 }), async () => {
    await assert.rejects(() => client.post("/drama/episodes/episode/production/runs", {}), (error: unknown) => {
      assert.ok(error instanceof BackendClientError);
      assert.equal(error.code, diagnostic.code);
      assert.deepEqual(error.diagnostics, [diagnostic]);
      assert.deepEqual(error.nextActions, [nextAction]);
      return true;
    });
  });
});

test("createBackendClient reads the Backend token from its configured data directory", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-backend-client-config-"));
  try {
    fs.writeFileSync(path.join(directory, "backend.json"), JSON.stringify({ token: "isolated-data-dir-token" }));
    assert.equal(createBackendClient("http://backend.test", { INFINITE_CANVAS_DATA_DIR: directory }).backendToken, "isolated-data-dir-token");
    assert.equal(createBackendClient("http://backend.test", { INFINITE_CANVAS_DATA_DIR: directory, INFINITE_CANVAS_BACKEND_TOKEN: "env-token" }).backendToken, "env-token");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

async function withFetch(
  implementation: typeof fetch,
  run: () => Promise<void>,
) {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("BackendClient keeps HTTP status and backend error code", async () => {
  await withFetch(
    (async () => new Response(JSON.stringify({ ok: false, error: "task not found", code: "TASK_NOT_FOUND" }), { status: 404 })) as typeof fetch,
    async () => {
      await assert.rejects(
        client.get("/runtime/tasks/missing"),
        (error: unknown) => {
          assert.ok(error instanceof BackendClientError);
          assert.equal(error.kind, "http");
          assert.equal(error.status, 404);
          assert.equal(error.code, "TASK_NOT_FOUND");
          return true;
        },
      );
    },
  );

  await withFetch(
    (async () => new Response(JSON.stringify({ ok: false, error: { code: "AUTH_REQUIRED", message: "permission denied" } }), { status: 403 })) as typeof fetch,
    async () => {
      await assert.rejects(client.get("/canvas/projects"), (error: unknown) => {
        assert.ok(error instanceof BackendClientError);
        assert.equal(error.kind, "http");
        assert.equal(error.status, 403);
        assert.equal(error.code, "AUTH_REQUIRED");
        return true;
      });
    },
  );

  await withFetch(
    (async () => new Response(JSON.stringify({ ok: false, error: "provider failed", code: "PROVIDER_FAILED" }), { status: 500 })) as typeof fetch,
    async () => {
      await assert.rejects(client.get("/canvas/generation"), (error: unknown) => {
        assert.ok(error instanceof BackendClientError);
        assert.equal(error.status, 500);
        assert.equal(error.code, "PROVIDER_FAILED");
        return true;
      });
    },
  );
});

test("BackendClient distinguishes network, timeout and invalid responses", async () => {
  await withFetch(
    (async () => {
      throw new Error("connection refused");
    }) as typeof fetch,
    async () => {
      await assert.rejects(client.get("/health"), (error: unknown) => {
        assert.ok(error instanceof BackendClientError);
        assert.equal(error.kind, "network");
        assert.equal(error.status, undefined);
        return true;
      });
    },
  );

  await withFetch(
    (async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    }) as typeof fetch,
    async () => {
      await assert.rejects(client.get("/health"), (error: unknown) => {
        assert.ok(error instanceof BackendClientError);
        assert.equal(error.kind, "timeout");
        return true;
      });
    },
  );

  await withFetch(
    (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
    async () => {
      await assert.rejects(client.getTask("missing-from-body"), (error: unknown) => {
        assert.ok(error instanceof BackendClientError);
        assert.equal(error.kind, "invalid_response");
        assert.equal(error.code, "BACKEND_INVALID_RESPONSE");
        return true;
      });
    },
  );
});

test("BackendClient reads one project by id without listing every canvas", async () => {
  let requestedUrl = "";
  await withFetch(
    (async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({ ok: true, project: { id: "project/1", revision: 4 } }), { status: 200 });
    }) as typeof fetch,
    async () => {
      const project = await client.getCanvasProject("project/1");
      assert.deepEqual(project, { id: "project/1", revision: 4 });
      assert.equal(new URL(requestedUrl).pathname, "/canvas/projects/project%2F1");
    },
  );
});

test("BackendClient parses replayed Backend SSE events and ignores heartbeats", async () => {
  const encoder = new TextEncoder();
  await withFetch(
    (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": heartbeat\n\nid: instance:1\nevent: task.updated\ndata: {\"id\":\"task-1\",\"type\":\"task.updated\",\"entityId\":\"task-1\",\"payload\":{\"status\":\"running\"}}\n\n"));
        controller.enqueue(encoder.encode("id: instance:2\nevent: events.sync\ndata: {\"cursor\":\"instance:2\",\"reset\":false}\n\n"));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch,
    async () => {
      const events = [];
      for await (const event of client.streamEvents()) events.push(event);
      assert.deepEqual(events.map((event) => event.type), ["task.updated", "events.sync"]);
      assert.equal((events[0].payload as Record<string, unknown>).status, "running");
    },
  );
});

test("episode search uses the shared paginated URL with a literal Chinese keyword", async () => {
  await withFetch(async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/drama/projects/search");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      keyword: "极乐圣地·四手局 & 别名", page: "2", pageSize: "4", dramaId: "drama",
    });
    return Response.json({ ok: true, page: 2, pageSize: 4, hasMore: false, matches: [] });
  }, async () => {
    assert.deepEqual((await client.searchDramaEpisodes("极乐圣地·四手局 & 别名", 2, 4, "drama")).matches, []);
  });
});
