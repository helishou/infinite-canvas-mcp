import type { BackendEventBus } from "../events.js";
import { recentSlowOperations } from "../engine-contract/slow-operation-diagnostics.js";
import type { Express } from "express";
import type { ServerDeps } from "../server.js";

export function registerEventStreamHttpRoutes(app: Express, { events, comfy }: {
  events: BackendEventBus;
  comfy: ServerDeps["comfy"];
}) {
  // ── Runtime status ────────────────────────────────────────────────
  app.get("/runtime/status", async (_req, res) => {
    const extra: Record<string, unknown> = {
      sqlite: true,
      node: process.version,
      slowOperations: recentSlowOperations(),
    };
    if (comfy) extra.comfyui = await comfy.status();
    res.json({ ok: true, ...extra });
  });
  app.get("/events", (req, res) => {
    res
      .status(200)
      .set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    res.flushHeaders();
    let closed = false;
    const write = (event: import("../events.js").BackendEvent) => {
      if (closed) return;
      // 客户端（浏览器）断连后写已关闭的 socket 会抛 EPIPE，吞掉以免崩进程。
      try {
        res.write(
          `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
      } catch {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
      }
    };
    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);
    const unsubscribe = events.subscribe(write);
    const replay = events.replay(
      req.get("Last-Event-ID") ||
        (typeof req.query.cursor === "string" ? req.query.cursor : undefined),
    );
    if (!replay.reset) replay.events.forEach(write);
    res.write(
      `id: ${replay.cursor}\nevent: events.sync\ndata: ${JSON.stringify({ cursor: replay.cursor, reset: replay.reset })}\n\n`,
    );
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("error", cleanup);
  });
}
