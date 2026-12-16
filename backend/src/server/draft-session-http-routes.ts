import { CanvasDraftSessionLeases } from "../canvas/draft-session-leases.js";
import type { Express } from "express";

export function registerDraftSessionHttpRoutes(app: Express) {
  const draftSessionLeases = new CanvasDraftSessionLeases();
  app.post("/canvas/draft-sessions/:owner/acquire", (req, res) => {
    const owner = String(req.params.owner || "").trim();
    const holderId =
      typeof req.body?.holderId === "string" ? req.body.holderId.trim() : "";
    if (!owner || !holderId)
      return void res
        .status(400)
        .json({ ok: false, error: "owner 和 holderId 必填" });
    const lease = draftSessionLeases.acquire(owner, holderId);
    if (!lease.owned)
      return void res.status(409).json({
        ok: false,
        code: "DRAFT_SESSION_LEASE_HELD",
        error: "这份草稿仍由另一窗口使用",
        lease,
      });
    res.json({ ok: true, lease });
  });
  app.get("/canvas/draft-sessions/:owner/lease", (req, res) => {
    const owner = String(req.params.owner || "").trim();
    const holderId =
      typeof req.query.holderId === "string" ? req.query.holderId.trim() : "";
    if (!owner)
      return void res.status(400).json({ ok: false, error: "owner 必填" });
    res.json({
      ok: true,
      lease: draftSessionLeases.status(owner, holderId || undefined),
    });
  });
  app.post("/canvas/draft-sessions/:owner/release", (req, res) => {
    const owner = String(req.params.owner || "").trim();
    const holderId =
      typeof req.body?.holderId === "string" ? req.body.holderId.trim() : "";
    if (!owner || !holderId)
      return void res
        .status(400)
        .json({ ok: false, error: "owner 和 holderId 必填" });
    res.json({
      ok: true,
      released: draftSessionLeases.release(owner, holderId),
    });
  });
}
