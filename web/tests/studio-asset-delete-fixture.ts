import path from "node:path";
import { once } from "node:events";
import { BackendDatabase } from "../../backend/src/db";
import { startServer } from "../../backend/src/server";
import { EpisodeProductionService } from "../../backend/src/drama/production";
import { registerDramaProductionRoutes } from "../../backend/src/server/drama-production-routes";
import { ensureProductionCanvas } from "../../backend/src/drama/production-canvas";
import { directorHash } from "../../backend/src/drama/director";
import { directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";

const directory = process.argv[2];
const db = new BackendDatabase(path.join(directory, "runtime.sqlite"));
const now = new Date().toISOString();
db.upsertCanvasFolder({ id: "demo", name: "测试剧目", isDrama: true, createdAt: now });
db.createCanvasProject({ id: "canvas1", nodes: [], connections: [] });
db.upsertDramaEpisode({ id: "ep1", dramaId: "demo", episodeNumber: 1, title: "第一集", synopsis: "", canvasId: "canvas1" });
const shared = ensureProductionCanvas(db, "shared-assets", "demo").project.id;
const config = { url: "http://127.0.0.1", token: "studio-delete-fixture", port: 0, origins: [] as string[] };
const { app, events } = startServer(db, config);
const episodeService = new EpisodeProductionService(db, events, directory, false, () => {});
const sharedService = new EpisodeProductionService(db, events, directory, true, () => {});
registerDramaProductionRoutes(app, episodeService, undefined, undefined, events);
registerDramaProductionRoutes(app, sharedService, undefined, "/canvas/projects/:episodeId/production", events);
const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, subject_registry: [], character_registry: [], scene_registry: [{ id: "S1", name: "分集场景", description: "分集场景说明" }], shots: [], segments: [], utterances: [], asset_plan: [{ id: "P1", kind: "prop", asset_name: "分集道具", description: "分集道具说明" }], asset_cards: [{ id: "P1", asset_id: "P1", generation_status: "pending", prompt: "分集道具" }], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } };
const director = directorProductionSchema.parse({ schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" }, source, sourceHash: directorHash(source), assets: {}, shotInputs: {}, modules: {}, artifacts: [], boundaries: [], unresolved: [], workflow: {}, executionAuthorized: false });
await episodeService.edit("ep1", { operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
for (const kind of ["scene", "prop", "character"] as const) {
    const id = "LIB_" + kind, entityId = kind === "prop" ? id : "ENTITY_" + kind;
    const name = kind === "scene" ? "共享场景" : kind === "prop" ? "共享道具" : "保留角色";
    db.upsertAsset({ id, kind, dramaId: "demo", title: name, coverUrl: "", tags: [], folderId: null, note: null, source: "studio", metadata: {}, data: { name, description: "测试" }, createdAt: now, updatedAt: now });
    const op = { type: "create_manual_director_asset" as const, assetPlan: { id, kind, asset_name: name, version: "v1", description: "测试", purpose: "测试", depends_on: [], status: "planned" as const, canvas_scope: "shared" as const, ...(kind !== "prop" ? { entity_id: entityId } : {}) },
        assetCard: { id, asset_id: id, asset_kind: kind, asset_version: "v1", prompt: "测试", references: [] },
        ...(kind !== "prop" ? { registryKind: kind, registryEntity: { id: entityId, name, description: "测试" } } : {}) };
    await sharedService.edit(shared, { operationId: "seed-" + kind, expectedRevision: sharedService.get(shared).revision, ops: [op] });
}
const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
process.send?.({ url: "http://127.0.0.1:" + (server.address() as {port:number}).port, shared });
process.once("disconnect", () => { server.closeAllConnections(); server.close(() => { db.close(); process.exit(0); }); });
