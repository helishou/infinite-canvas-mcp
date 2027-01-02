import { CANVAS_REFERENCE_ASSETS_ROUTE, CANVAS_REFERENCE_ANALYSIS_ROUTE } from "@basketikun/canvas-agent/collaboration-api";
import type { Request, Response, Router } from "express";

import { CanvasReferenceService } from "../canvas/reference-service.js";

export function registerCanvasReferenceRoutes(router: Router, service: CanvasReferenceService) {
    router.get(CANVAS_REFERENCE_ASSETS_ROUTE, (req: Request, res: Response) => {
        try { res.json({ ok: true, assets: service.list(String(req.params.id || "")) }); }
        catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
    router.get("/canvas/projects/:id/reference-write-monitor", (req: Request, res: Response) => {
        try { res.json({ ok: true, monitor: service.monitor(String(req.params.id || "")) }); }
        catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
    router.post(CANVAS_REFERENCE_ASSETS_ROUTE + "/batch", (req: Request, res: Response) => {
        try {
            const body = recordOf(req.body);
            const assets = Array.isArray(body.assets) ? body.assets.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item))) : [];
            res.status(201).json({ ok: true, assets: service.upsertMany(String(req.params.id || ""), assets) });
        } catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
    router.post(CANVAS_REFERENCE_ASSETS_ROUTE, (req: Request, res: Response) => {
        try { const projectId = String(req.params.id || ""); const asset = service.upsert(projectId, recordOf(req.body)); res.status(201).json({ ok: true, projectId, asset, revision: service.revision(projectId) }); }
        catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
    router.post(CANVAS_REFERENCE_ANALYSIS_ROUTE, (req: Request, res: Response) => {
        try { const projectId = String(req.params.id || ""); const asset = service.analyze(projectId, req.body); res.json({ ok: true, projectId, asset, revision: service.revision(projectId) }); }
        catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
    router.delete(CANVAS_REFERENCE_ASSETS_ROUTE + "/:assetId", (req: Request, res: Response) => {
        try { res.json({ ok: true, deleted: service.remove(String(req.params.id || ""), String(req.params.assetId || "")) ? 1 : 0 }); }
        catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
    router.post("/canvas/projects/:id/reference-validation", (req: Request, res: Response) => {
        try {
            const body = recordOf(req.body);
            res.json({ ok: true, validation: service.validate(String(req.params.id || ""), String(body.nodeId || ""), String(body.segmentId || "")) });
        } catch (error) { res.status(400).json({ ok: false, error: messageOf(error) }); }
    });
}

function recordOf(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }
