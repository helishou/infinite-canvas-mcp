import assert from "node:assert/strict";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocket } from "ws";
import { BackendDatabase } from "./db.js";
import { BackendEventBus } from "./events.js";
import { CanvasRealtimeHub } from "./canvas/realtime-hub.js";
import { startServer, setSelectionRealtime } from "./server.js";

test("canvas selection view 合并网页实时选区（presence），不依赖持久化 selectedNodeIds", { timeout: 15_000 }, async (t) => {
  const db = new BackendDatabase(":memory:");
  const events = new BackendEventBus();
  db.createCanvasProject({
    id: "sel",
    title: "选区画布",
    revision: 0,
    nodes: [
      { id: "n1", type: "image", title: "节点一", position: { x: 0, y: 0 } },
      { id: "n2", type: "image", title: "节点二", position: { x: 1, y: 1 } },
      { id: "n3", type: "image", title: "节点三", position: { x: 2, y: 2 } },
    ],
    connections: [{ id: "to-n1", fromNodeId: "n2", toNodeId: "n1" }],
  });
  console.error("after create, project:", JSON.stringify(db.getCanvasProject("sel"))?.slice?.(0, 120));

  const config = { url: "http://127.0.0.1:0", token: "test", port: 0, origins: [], listenHost: "127.0.0.1" } as unknown as import("./config.js").ResolvedConfig;
  const { app } = startServer(db, config, { events });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  console.error("listening on", port);

  let ws: WebSocket | undefined;
  const hub = new CanvasRealtimeHub(config, db, events);
  try {
    setSelectionRealtime(hub);
    hub.attach(server);

    ws = new WebSocket(`ws://127.0.0.1:${port}/canvas/realtime?token=test&projectId=sel&clientId=browser`);
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "presence", selectedNodeIds: ["n3", "stale", "n1", "n3"], revision: 0, color: "#0f766e" }));

    for (let i = 0; i < 50 && hub.participants("sel").every((p) => (p.selectedNodeIds ?? []).length === 0); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    console.error("hub participants selection:", JSON.stringify(hub.participants("sel").map((p) => p.selectedNodeIds)));

    const snapshots = t.mock.method(db, "getCanvasProjectNodeSnapshot");
    const selectionUrl = `http://127.0.0.1:${port}/canvas/projects/sel?view=selection&token=test`;
    const res = await fetch(selectionUrl + "&nodeIds=" + encodeURIComponent(JSON.stringify(["n2"])));
    const text = await res.text();
    console.error("status:", res.status, "body:", text.slice(0, 400));
    const body = JSON.parse(text) as { ok: boolean; project?: { nodeCount: number; nodes: Array<{ id: string }>; connections?: Array<{ id: string }> } };
    const ids = (body.project?.nodes ?? []).map((n) => n.id);
    assert.deepEqual(ids, ["n1", "n3"], "网页实时选区应被 view=selection 合并读出");
    assert.deepEqual(body.project?.connections?.map(c => c.id), ["to-n1"]);
    assert.equal(snapshots.mock.callCount(), 1);
    db.applyCanvasProjectOperations("sel", 0, [{ type: "select_nodes", ids: ["n2", "n3"] }]);
    const combined = await (await fetch(selectionUrl + "&projection=summary")).json() as typeof body;
    assert.deepEqual(combined.project?.nodes.map(n => n.id), ["n1", "n2", "n3"]);
    assert.equal(combined.project?.connections, undefined);
    assert.equal(snapshots.mock.callCount(), 2);
    assert.deepEqual(db.getCanvasProject("sel")?.selectedNodeIds, ["n2", "n3"]);
  } finally {
    setSelectionRealtime(undefined);
    ws?.close();
    hub.close();
    server.close();
    db.close();
  }
});
