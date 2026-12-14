import type { Stores } from "../stores/types.js";
import { diagnoseCanvasProject } from "../canvas/project-diagnostics.js";
import { detectLineInset, type DetectLineInsetParams } from "../canvas/image-split-detect.js";
import type { Express } from "express";

export function registerCanvasImageHttpRoutes(app: Express, { stores }: {
  stores: Stores;
}) {
  // ── Image split: auto-detect 切分线宽度 ───────────────────────────────
  app.post("/canvas/image-split/detect-line-inset", async (req, res) => {
    const body = req.body as {
      dataUrl?: string;
      rows?: number;
      columns?: number;
      horizontalLines?: number[];
      verticalLines?: number[];
    };
    if (!body.dataUrl)
      return void res
        .status(400)
        .json({ ok: false, error: "需要提供 dataUrl" });
    if (typeof body.rows !== "number" || typeof body.columns !== "number") {
      return void res
        .status(400)
        .json({ ok: false, error: "rows / columns 必填" });
    }
    const match = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(
      String(body.dataUrl),
    );
    if (!match)
      return void res
        .status(400)
        .json({ ok: false, error: "dataUrl 必须是 base64 data URL" });
    const buffer = Buffer.from(match[1], "base64");
    const params: DetectLineInsetParams = {
      rows: Math.max(1, Math.floor(body.rows)),
      columns: Math.max(1, Math.floor(body.columns)),
      horizontalLines: Array.isArray(body.horizontalLines)
        ? body.horizontalLines
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n))
        : undefined,
      verticalLines: Array.isArray(body.verticalLines)
        ? body.verticalLines
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n))
        : undefined,
    };
    try {
      const result = await detectLineInset(buffer, params);
      res.json({ ok: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ ok: false, error: message });
    }
  });
  app.get("/canvas/projects/:id/diagnostics", (req, res) => {
    const project = stores.projects.get(req.params.id);
    if (!project)
      return void res
        .status(404)
        .json({ ok: false, error: `画布不存在: ${req.params.id}` });
    res.json({
      ok: true,
      projectId: project.id,
      revision: Number(project.revision || 0),
      issues: diagnoseCanvasProject(project, stores),
    });
  });
}
