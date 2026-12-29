import type { Express } from "express";
import type { FinalComposer } from "../drama/final-composer.js";
import type { PipelineStore } from "../drama/pipeline-store.js";

/** Shared existing manual composition endpoint. The CLI/Studio may use it
 * without admitting another episode or generating any new segments. */
export function registerDramaFinalComposeRoutes(app: Express, pipeline: Pick<PipelineStore,"episodeRenderPending">, composer: Pick<FinalComposer,"recomposeIfStale">) {
    app.post("/drama/episodes/:episodeId/final/recompose", async (req, res) => {
        try {
            if (pipeline.episodeRenderPending(req.params.episodeId)) return void res.status(409).json({ ok: false, error: "本集已在流水线排队合成" });
            const result = await composer.recomposeIfStale(req.params.episodeId, { force: (req.body as Record<string, unknown> | undefined)?.force === true });
            res.json({ ok: result.status !== "failed", ...result });
        } catch (error) {
            res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });
}
