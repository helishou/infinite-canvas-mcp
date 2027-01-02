import crypto from "node:crypto";
import { EPISODE_SOURCE_CHARS } from "@basketikun/canvas-agent/drama/chapter-episodes";
import { inspectConfirmedPortrait } from "../drama/portrait-visual-evidence.js";
import { searchSharedIdentityCandidates } from "../drama/shared-identity.js";
import { sharedAssetVersionsForAsset } from "../drama/shared-assets.js";
import { summarizeVersionDuration } from "../drama/production-version-compare.js";
import { episodeCanvasRead } from "../drama/episode-read.js";
import { withDerivedStoryboardTracks } from "../drama/storyboard-track.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";
import type { Express } from "express";
import type { BackendDatabase } from "../db.js";
import type { ServerDeps } from "../server.js";

export function registerDramaManagementHttpRoutes(app: Express, { db, stores, events, renameEpisodeTitle }: {
  db: BackendDatabase;
  stores: Pick<Stores, "assets" | "projects" | "media" | "canvasFolders" | "tasks">;
  events: BackendEventBus;
  renameEpisodeTitle: ServerDeps["renameEpisodeTitle"];
}) {
  app.delete("/drama/projects/:dramaId", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    if (!db.isDramaProject(dramaId))
      return void res.status(404).json({ ok: false, error: "剧目不存在" });
    const freeCanvasIds: string[] = Array.isArray(req.body?.freeCanvasIds)
      ? [...new Set<string>((req.body.freeCanvasIds as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
    const deleteAssets = req.body?.deleteAssets === true;
    const deletedCanvasIds: string[] = [...new Set([...db.listDramaCanvasIds(dramaId), ...freeCanvasIds])];
    const dramaFiles = stores.assets.list({ kind: "drama-file", dramaId });
    // 必须在删剧目之前取快照：drama_projects 行一删，assets.drama_id 就会被外键置空，
    // 之后再按剧目查资产已经查不到了。
    const dramaAssets = deleteAssets ? stores.assets.list({ dramaId }) : [];
    let deleted: number;
    try {
      deleted = db.deleteDramaProject(dramaId, freeCanvasIds);
    } catch (error) {
      return void res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    for (const asset of dramaFiles) {
      const storageKey = typeof asset.data.storageKey === "string" ? asset.data.storageKey : "";
      stores.assets.delete(asset.id);
      if (storageKey) stores.media.delete(storageKey);
    }
    // 资产库条目只在用户明确选择时随剧目清掉；默认保留（失去剧目后归属回落「未归属」）。
    let deletedAssets = 0;
    for (const asset of dramaAssets) {
      if (db.deleteAssetRecord(asset.id) <= 0) continue;
      deletedAssets++;
      events.publish({ type: "asset.updated", entityId: asset.id, payload: { deleted: 1 } });
    }
    for (const canvasId of deletedCanvasIds) events.publishCanvasSnapshot({ entityId: canvasId, payload: { deleted: 1 } });
    events.publishCanvasFolder({ entityId: dramaId, payload: { deleted } });
    res.json({ ok: true, deleted, deletedAssets });
  });
  // ── Drama episodes：剧目 → 分集 → 画布 ───────────────────────────────
  app.get("/drama/projects/search", (req, res) => {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim().slice(0, 100) : "";
    if (!keyword) return void res.status(400).json({ ok: false, code: "SEARCH_KEYWORD_REQUIRED", error: "请提供剧目名或分集标题" });
    const requestedPage = Number(req.query.page ?? 1);
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 && requestedPage <= 1_000_000 ? requestedPage : 1;
    const requestedSize = Number(req.query.pageSize ?? req.query.limit ?? 20);
    const pageSize = Math.max(1, Math.min(req.query.pageSize === undefined ? 50 : 100, Number.isFinite(requestedSize) ? Math.floor(requestedSize) || 20 : 20));
    const dramaId = typeof req.query.dramaId === "string" ? req.query.dramaId : "";
    const matches = db.db.prepare(`SELECT f.id AS dramaId, f.name AS dramaName,
        e.id AS episodeId, e.episode_number AS episodeNumber, e.title AS episodeTitle, e.canvas_id AS canvasId,
        CASE WHEN instr(lower(COALESCE(e.title, '')), lower(?)) > 0 THEN 'episode-title'
             WHEN instr(lower(f.name), lower(?)) > 0 THEN 'drama-name'
             WHEN EXISTS (SELECT 1 FROM json_each(d.tags_json) tag WHERE instr(lower(CAST(tag.value AS TEXT)), lower(?)) > 0)
               THEN 'drama-tag' ELSE 'outline-text' END AS matchedBy
      FROM drama_projects d JOIN canvas_folders f ON f.id=d.folder_id
      LEFT JOIN drama_episodes e ON e.drama_id=f.id
      WHERE (? = '' OR f.id = ?) AND (instr(lower(f.name), lower(?)) > 0
          OR instr(lower(COALESCE(e.title, '')), lower(?)) > 0
          OR EXISTS (SELECT 1 FROM json_each(d.tags_json) tag WHERE instr(lower(CAST(tag.value AS TEXT)), lower(?)) > 0)
          OR instr(lower(COALESCE(d.outline, '')), lower(?)) > 0)
      ORDER BY CASE matchedBy WHEN 'episode-title' THEN 0 WHEN 'drama-name' THEN 1 WHEN 'drama-tag' THEN 2 ELSE 3 END,
               f.name, f.id, e.episode_number, e.id LIMIT ? OFFSET ?`)
      .all(keyword, keyword, keyword, dramaId, dramaId, keyword, keyword, keyword, keyword, pageSize + 1, (page - 1) * pageSize);
    res.json({ ok: true, keyword, matches: matches.slice(0, pageSize), hasMore: matches.length > pageSize, page, pageSize });
  });
  app.get("/drama/projects/:dramaId", (req, res) => {
    const drama = db.listCanvasFolders(String(req.params.dramaId))[0];
    if (!drama?.isDrama) return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    if (req.query.view === "summary") {
      const description = String(drama.description || ""), outline = String(drama.outline || "");
      return void res.json({ ok: true, drama: {
        id: drama.id, name: drama.name, updatedAt: drama.updatedAt,
        ...(Array.isArray(drama.tags) ? { tags: drama.tags } : {}),
        descriptionPreview: description.slice(0, 240), descriptionLength: description.length,
        outlinePreview: outline.slice(0, 360), outlineLength: outline.length,
      } });
    }
    res.json({ ok: true, drama });
  });
  // 单资产版本记录（只读真值 drama_asset_versions）：按 asset_id 拉历史版本，含 storage_key/来源/快照。
  app.get("/drama/projects/:dramaId/portrait-authority", (req,res) => {
    const dramaId=String(req.params.dramaId), projectId=String(req.query.sourceProjectId||""), nodeId=String(req.query.sourceNodeId||"");
    if (!db.isDramaProject(dramaId) || !projectId || !nodeId) return void res.status(400).json({ok:false,error:"缺少角色来源"});
    const match=searchSharedIdentityCandidates(db,{consumerOwner:{kind:"canvas",id:projectId},kind:"character"})
        .find(row=>row.dramaId===dramaId&&row.sourceProjectId===projectId&&row.sourceNodeId===nodeId&&row.sourceRole==="canonical");
    if (!match?.portraitAuthority) return void res.status(404).json({ok:false,error:"无唯一共享角色来源"});
    res.json({ok:true,assetId:match.assetId,sourceProjectId:projectId,sourceNodeId:nodeId,authority:match.portraitAuthority});
  });
  app.post("/drama/projects/:dramaId/portrait-authority/inspect", async (req,res) => {
    try {
      const evidence=await inspectConfirmedPortrait(db,String(req.params.dramaId),req.body);
      res.json({ok:true,evidence,mediaSubmitted:false});
    } catch(error) {
      res.status((error as {code?:string})?.code==="PORTRAIT_CHANGED"?409:400)
        .json({ok:false,error:error instanceof Error?error.message:String(error)});
    }
  });
  app.get("/drama/projects/:dramaId/asset-versions", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const assetId = typeof req.query.assetId === "string" ? req.query.assetId.trim() : "";
    const drama = db.listCanvasFolders(dramaId)[0];
    if (!drama?.isDrama) return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    if (!assetId) return void res.status(400).json({ ok: false, code: "ASSET_ID_REQUIRED", error: "缺少 assetId" });
    res.json({ ok: true, assetId, versions: sharedAssetVersionsForAsset(db, dramaId, assetId) });
  });
  app.get("/drama/projects/:dramaId/episodes", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const drama = stores.canvasFolders
      .list()
      .find((item) => item.id === dramaId);
    if (!drama)
      return void res.status(404).json({ ok: false, error: "剧目不存在" });
    if (req.query.view === "summary") {
      const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const pageSize = Math.max(1, Math.min(100, Math.floor(Number(req.query.pageSize) || 20)));
      return void res.json({ ok: true, dramaId, ...db.listDramaEpisodeSummaries(dramaId, page, pageSize) });
    }
    const episodes = db.listDramaEpisodes(dramaId);
    // 制作稿摘要随分集一起给：全剧自动编排据此跳过已有制作稿的老集（迁移剧目没有作业历史）。
    const productions = db.listEpisodeProductionSummaries(dramaId);
    res.json({ ok: true, dramaId, episodes, productions });
  });
  // Studio episode cards need only the latest published duration, not every version's comparison summary.
  app.get("/drama/projects/:dramaId/version-durations", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    if (!db.listCanvasFolders(dramaId)[0]?.isDrama)
      return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    const rows = db.db.prepare(`SELECT e.id, v.snapshot_json
      FROM drama_episodes e
      JOIN episode_production_versions v ON v.episode_id=e.id AND v.version=(
        SELECT latest.version FROM episode_production_versions latest
        WHERE latest.episode_id=e.id ORDER BY latest.version DESC LIMIT 1
      )
      WHERE e.drama_id=? AND e.canvas_id IS NOT NULL AND e.canvas_id<>''`).all(dramaId) as Array<{ id: string; snapshot_json: string }>;
    const lookup = (key: string) => db.getMediaFile(key)?.durationMs ?? null;
    const durations = Object.fromEntries(rows.flatMap(({ id, snapshot_json }) => {
      let snapshot: unknown;
      try { snapshot = JSON.parse(snapshot_json); } catch { return []; }
      const { durationSec, durationSource } = summarizeVersionDuration(snapshot, lookup);
      return [[id, { durationMs: durationSec === null ? null : durationSec * 1000, durationSource }]];
    }));
    res.json({ ok: true, durations });
  });
  app.get("/dramas/:dramaId/scenes", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const drama = stores.canvasFolders.list().find((item) => item.id === dramaId && item.isDrama);
    if (!drama) return void res.status(404).json({ ok: false, code: "DRAMA_NOT_FOUND", error: "剧目不存在" });
    const episodeId = typeof req.query.episodeId === "string" ? req.query.episodeId.trim() : "";
    const includeOrphaned = req.query.includeOrphaned === "true";
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const pageSize = Math.max(1, Math.min(100, Math.floor(Number(req.query.pageSize) || 20)));
    const where = ["s.drama_id = ?", ...(!includeOrphaned ? ["s.episode_id IS NOT NULL"] : []), ...(episodeId ? ["s.episode_id = ?"] : [])].join(" AND ");
    const params = [dramaId, ...(episodeId ? [episodeId] : [])];
    const total = Number((db.db.prepare(`SELECT COUNT(*) AS count FROM drama_scene_instances s WHERE ${where}`).get(...params) as { count?: number } | undefined)?.count || 0);
    const rows = db.db.prepare(`SELECT s.id, s.episode_id, s.source_scene_key, s.environment_id, s.scene_order, s.title, s.source_hash, s.status, s.created_at, s.updated_at, c.canvas_id
      FROM drama_scene_instances s LEFT JOIN drama_scene_canvases c ON c.scene_id = s.id
      WHERE ${where} ORDER BY s.scene_order, s.id LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
    const scenes = rows.map((row) => ({
      id: String(row.id), dramaId, episodeId: row.episode_id ?? null, sourceSceneKey: row.source_scene_key,
      environmentId: row.environment_id ?? null, order: Number(row.scene_order || 0), title: row.title,
      sourceHash: row.source_hash, status: row.status, canvasId: row.canvas_id ?? null,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }));
    res.json({ ok: true, dramaId, scenes, page, pageSize, total, nextPage: page * pageSize < total ? page + 1 : null });
  });
  app.get("/drama/scenes/:sceneId", (req, res) => {
    const row = db.db.prepare(`SELECT s.id, s.drama_id, s.episode_id, s.source_scene_key, s.environment_id, s.scene_order, s.title, s.source_hash, s.status, s.created_at, s.updated_at, c.canvas_id
      FROM drama_scene_instances s LEFT JOIN drama_scene_canvases c ON c.scene_id = s.id WHERE s.id = ?`).get(String(req.params.sceneId || "")) as Record<string, unknown> | undefined;
    if (!row) return void res.status(404).json({ ok: false, code: "SCENE_NOT_FOUND", error: "制作场次不存在" });
    const dramaId = String(row.drama_id || "");
    const drama = stores.canvasFolders.list().find((item) => item.id === dramaId && item.isDrama);
    const episodeId = row.episode_id == null ? null : String(row.episode_id);
    const episode = episodeId ? db.getDramaEpisode(episodeId) : null;
    res.json({ ok: true, scene: {
      id: String(row.id), dramaId, dramaName: drama?.name || null, episodeId,
      episodeTitle: episode?.title || null, sourceSceneKey: row.source_scene_key,
      environmentId: row.environment_id ?? null, order: Number(row.scene_order || 0),
      title: row.title, sourceHash: row.source_hash, status: row.status,
      canvasId: row.canvas_id ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
    } });
  });
  app.post("/drama/projects/:dramaId/episodes", (req, res) => {
    const dramaId = String(req.params.dramaId || "");
    const drama = stores.canvasFolders
      .list()
      .find((item) => item.id === dramaId);
    if (!drama)
      return void res.status(404).json({ ok: false, error: "剧目不存在" });
    const body = req.body as {
      id?: unknown;
      episodeNumber?: unknown;
      title?: unknown;
      synopsis?: unknown;
      fullPlot?: unknown;
      sourceFormat?: unknown;
      sourceText?: unknown;
      chapterIds?: unknown;
      canvasId?: unknown;
    };
    const episodeNumber = Number(body.episodeNumber);
    if (!Number.isInteger(episodeNumber) || episodeNumber < 1)
      return void res
        .status(400)
        .json({ ok: false, error: "episodeNumber 必须是大于等于 1 的整数" });
    const title = String(body.title ?? `第 ${episodeNumber} 集`).trim();
    if ([...title].length > 60)
      return void res.status(400).json({ ok: false, error: "集标题不能超过 60 字" });
    const synopsis = String(body.synopsis ?? "");
    // 影策 AddEpisodeModal 的三种素材类型；未知/空值按 novel 归一（对齐影策 NormalizeSourceFormat）。
    if (body.chapterIds !== undefined && (!Array.isArray(body.chapterIds) || !body.chapterIds.length ||
      body.chapterIds.length > 12 || body.chapterIds.some((id) => typeof id !== "string" || !id) ||
      new Set(body.chapterIds).size !== body.chapterIds.length)) {
      return void res.status(400).json({ ok: false, error: "chapterIds 必须是 1 至 12 个不重复的章节 ID" });
    }
    const requestedChapterIds = (body.chapterIds ?? []) as string[];
    const requestedChapters = requestedChapterIds.map((id) => db.getSourceChapter(id, dramaId));
    if (requestedChapters.some((chapter) => !chapter)) {
      return void res.status(400).json({ ok: false, error: "章节不存在或不属于当前剧目" });
    }
    if (requestedChapterIds.length && String(body.sourceText ?? "").trim()) {
      return void res.status(400).json({ ok: false, error: "章节引用与分集原文不能同时提交" });
    }
    const requestedFormat = String(requestedChapters[0]?.sourceFormat || body.sourceFormat || "").trim();
    const sourceFormat = ["novel", "script", "storyboard"].includes(requestedFormat) ? requestedFormat : "novel";
    const sourceText = String(body.sourceText ?? "").replace(/\r\n/g, "\n").trim();
    const sourceChars = [...sourceText.replace(/\s/g, "")].length;
    if (sourceChars > EPISODE_SOURCE_CHARS)
      return void res.status(400).json({ ok: false, error: `本集原文 ${sourceChars} 字，单集不超过 ${EPISODE_SOURCE_CHARS} 字，请拆成多集分别添加` });
    // 原文是本集素材真值；未显式给剧情正文时用原文初始化 fullPlot，让下游拆解直接用得上。
    const fullPlot = body.fullPlot === undefined ? sourceText : String(body.fullPlot);
    const canvasId =
      body.canvasId === undefined ||
      body.canvasId === null ||
      body.canvasId === ""
        ? null
        : String(body.canvasId);
    if (canvasId && !db.getCanvasProject(canvasId))
      return void res
        .status(404)
        .json({ ok: false, error: "绑定的画布不存在" });
    const canvasOwner = canvasId
      ? db.getDramaEpisodeByCanvasId(canvasId)
      : null;
    if (canvasOwner)
      return void res
        .status(409)
        .json({ ok: false, error: `画布已绑定到分集: ${canvasOwner.id}` });
    if (db.getDramaEpisodeByNumber(dramaId, episodeNumber))
      return void res
        .status(409)
        .json({
          ok: false,
          error: `分集编号已存在: ${dramaId}/${episodeNumber}`,
        });
    try {
      // 手工加集不受分集规划门禁：制作台顶部「+ 添加第 N 集」随时可加（影策
      // episode-rail.tsx:123-124），只有底部整行入口在 planning 时禁用。
      // 规划中的章节由 commitGrouping 的游标 CAS 保护，重复集号仍由上面的校验拦住。
      // 批量建集（原剧本页逐集调本路由）会绕过 commitGrouping，导致 source_chapters
      // 从未同步；后续 script 阶段拿不到章节原文。建集时若章节为空，先按真值同步一次。
      if (!requestedChapterIds.length && !db.listSourceChapters(dramaId).length) {
        const plan = (drama as unknown as { productionPlan?: Record<string, unknown> }).productionPlan;
        const sourceScript = String(plan?.sourceScript || "");
        if (sourceScript.trim()) {
          const split = (plan?.sourceSplit && typeof plan.sourceSplit === "object" ? plan.sourceSplit : {}) as Record<string, unknown>;
          db.syncSourceChapters(dramaId, sourceScript, {
            excluded: Array.isArray(split.excluded) ? split.excluded.map(Number) : [],
            maxChars: Number(split.maxChars) || 3000,
          }, String(plan?.episodeMode || "") === "auto" ? "auto" : "chapter");
        }
      }
      const episode = db.upsertDramaEpisode({
        id: typeof body.id === "string" ? body.id : undefined,
        dramaId,
        episodeNumber,
        title,
        synopsis,
        fullPlot,
        sourceFormat,
        sourceText,
        chapterIds: requestedChapterIds,
        canvasId,
      });
      events.publish({
        type: "drama-episode.updated",
        entityId: episode.id,
        payload: episode,
      });
      res.status(201).json({ ok: true, episode });
    } catch (error) {
      res
        .status(409)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  app.get("/drama/episodes/:episodeId", (req, res) => {
    const view = req.query.view === undefined ? "full" : String(req.query.view);
    if (view !== "summary" && view !== "full")
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "view 必须是 summary 或 full" });
    // 网页不传 canvasView，保持整张画布的既有行为；Agent/MCP 显式传 ref 只取引用。
    const canvasView = req.query.canvasView === undefined ? "full" : String(req.query.canvasView);
    if (canvasView !== "ref" && canvasView !== "full")
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "canvasView 必须是 ref 或 full" });
    const saved = db.getDramaEpisode(req.params.episodeId);
    if (!saved)
      return void res.status(404).json({ ok: false, error: "分集不存在" });
    const cut = db.finalFromProduction(saved.id);
    const finalResource = cut.resource || saved.finalResource;
    const episode = { ...saved, finalResource, finalDurationMs: finalResource ? db.getMediaFile(finalResource)?.durationMs ?? null : null,
      ...(cut.resource && cut.resource !== saved.finalResource ? { finalStale: true, subtitleSrt: cut.srt } : {}) };
    if (view === "summary") {
      const { fullPlot: _fullPlot, sourceText: _sourceText, ...summary } = episode;
      return void res.json({ ok: true, episode: summary });
    }
    // 制作台段卡与画布面板/生成准备读同一份派生视图：分镜关键帧 + 人工排序/启停即时生效，
    // 不再把画布上那份可能停在旧编译的副本当真值。ref 视图没有节点正文，无需派生。
    const readCanvas = episode.canvasId && canvasView === "full"
      ? withDerivedStoryboardTracks(db, episode.canvasId, db.getCanvasProject(episode.canvasId)).project ?? null
      : (episode.canvasId ? db.getCanvasProject(episode.canvasId) : null);
    if (req.query.plotChunkBytes !== undefined) {
      const chunkBytes = Number(req.query.plotChunkBytes);
      if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 65536)
        return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "plotChunkBytes 必须为 1 到 65536 之间的整数" });
      const fullPlot = String(episode.fullPlot || ""), bytes = new TextEncoder().encode(fullPlot);
      const sha256 = crypto.createHash("sha256").update(fullPlot, "utf8").digest("hex");
      const selection = JSON.stringify({ episodeId: episode.id, updatedAt: episode.updatedAt, sha256, chunkBytes });
      let offset = 0;
      if (typeof req.query.plotCursor === "string") {
        let cursor: Record<string, unknown>;
        try { cursor = JSON.parse(decodeURIComponent(req.query.plotCursor)); } catch { return void res.status(400).json({ ok: false, code: "INVALID_CURSOR", error: "剧情游标格式无效" }); }
        if (cursor.selection !== selection) return void res.status(409).json({ ok: false, code: "READ_CURSOR_EXPIRED", error: "分集正文或版本已变化，请重新读取" });
        offset = Number(cursor.offset);
        if (!Number.isSafeInteger(offset) || offset < 0) return void res.status(400).json({ ok: false, code: "INVALID_CURSOR", error: "剧情游标偏移无效" });
      }
      if (offset > bytes.length || (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80))
        return void res.status(400).json({ ok: false, code: "INVALID_CURSOR", error: "剧情游标不是 UTF-8 边界" });
      let end = Math.min(bytes.length, offset + chunkBytes);
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      if (end === offset && offset < bytes.length) return void res.status(400).json({ ok: false, code: "CHUNK_TOO_SMALL", error: "plotChunkBytes 无法容纳下一个字符" });
      const { fullPlot: _fullPlot, ...episodeSummary } = episode;
      const nextCursor = end < bytes.length ? encodeURIComponent(JSON.stringify({ selection, offset: end })) : null;
      return void res.json({ ok: true, episode: episodeSummary, fullPlotChunk: {
        sha256, bytes: bytes.length, offset,
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(offset, end)), nextCursor,
      }, ...episodeCanvasRead(readCanvas, canvasView) });
    }
    res.json({
      ok: true,
      episode,
      ...episodeCanvasRead(readCanvas, canvasView),
    });
  });
  app.patch("/drama/episodes/:episodeId", async (req, res) => {
    const body = req.body as {
      episodeNumber?: unknown;
      title?: unknown;
      synopsis?: unknown;
      fullPlot?: unknown;
      sourceFormat?: unknown;
      sourceText?: unknown;
      canvasId?: unknown;
    };
    const patch: {
      episodeNumber?: number;
      title?: string;
      synopsis?: string;
      fullPlot?: string;
      sourceFormat?: string;
      sourceText?: string;
      canvasId?: string | null;
    } = {};
    if (body.episodeNumber !== undefined) {
      const value = Number(body.episodeNumber);
      if (!Number.isInteger(value) || value < 1)
        return void res
          .status(400)
          .json({ ok: false, error: "episodeNumber 必须是大于等于 1 的整数" });
      patch.episodeNumber = value;
    }
    const oldTitle = db.getDramaEpisode(req.params.episodeId)?.title || "";
    if (body.title !== undefined) patch.title = String(body.title).trim();
    if (body.synopsis !== undefined) patch.synopsis = String(body.synopsis);
    if (body.fullPlot !== undefined) patch.fullPlot = String(body.fullPlot);
    if (body.sourceFormat !== undefined) {
      const requested = String(body.sourceFormat).trim();
      patch.sourceFormat = ["novel", "script", "storyboard"].includes(requested) ? requested : "novel";
    }
    if (body.sourceText !== undefined) {
      const text = String(body.sourceText).replace(/\r\n/g, "\n").trim();
      const chars = [...text.replace(/\s/g, "")].length;
      if (chars > EPISODE_SOURCE_CHARS)
        return void res.status(400).json({ ok: false, error: `本集原文 ${chars} 字，单集不超过 ${EPISODE_SOURCE_CHARS} 字` });
      patch.sourceText = text;
    }
    if (body.canvasId !== undefined)
      patch.canvasId =
        body.canvasId === null || body.canvasId === ""
          ? null
          : String(body.canvasId);
    if (patch.canvasId && !db.getCanvasProject(patch.canvasId))
      return void res
        .status(404)
        .json({ ok: false, error: "绑定的画布不存在" });
    try {
      const episode = db.updateDramaEpisode(req.params.episodeId, patch);
      if (!episode)
        return void res.status(404).json({ ok: false, error: "分集不存在" });
      if (renameEpisodeTitle && patch.title && patch.title !== oldTitle)
        await renameEpisodeTitle(episode.id, oldTitle, patch.title);
      events.publish({
        type: "drama-episode.updated",
        entityId: episode.id,
        payload: episode,
      });
      res.json({
        ok: true,
        episode,
        canvas: episode.canvasId ? db.getCanvasProject(episode.canvasId) : null,
      });
    } catch (error) {
      res
        .status(409)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  // 成片真列写入：与制作稿 director.workflow.finalResource 双写（pipeline render / stale / 字幕）。
  app.post("/drama/episodes/:episodeId/final-resource", (req, res) => {
    const body = req.body as { storageKey?: unknown; stale?: unknown; subtitleSrt?: unknown };
    const patch: { storageKey?: string; stale?: boolean; subtitleSrt?: string } = {};
    if (body.storageKey !== undefined) patch.storageKey = String(body.storageKey);
    if (body.stale !== undefined) patch.stale = Boolean(body.stale);
    if (body.subtitleSrt !== undefined) patch.subtitleSrt = String(body.subtitleSrt);
    if (!db.getDramaEpisode(req.params.episodeId))
      return void res.status(404).json({ ok: false, error: "分集不存在" });
    try {
      db.setEpisodeFinalResource(req.params.episodeId, patch);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.delete("/drama/episodes/:episodeId", (req, res) => {
    const episode = db.getDramaEpisode(req.params.episodeId);
    // 兼容旧行为：不存在的集仍回 deleted=0，不引入新的 404 分支。
    if (!episode) return void res.json({ ok: true, deleted: 0 });
    const guard = db.dramaEpisodeDeleteGuard(episode);
    const compact = (value: unknown) => String(value ?? "").replace(/\s+/g, "");
    const supplied = req.body?.confirmText ?? req.query?.confirmText;
    if (guard.required && compact(supplied) !== compact(guard.confirmText)) {
      return void res.status(409).json({
        ok: false,
        code: "EPISODE_CONFIRM_REQUIRED",
        reason: "episodeConfirmRequired",
        error: `第 ${episode.episodeNumber} 集${guard.reasons.join("、")}，删除后视频、成片与历史版本无法恢复；请输入“${guard.confirmText}”确认删除`,
        confirmText: guard.confirmText,
        episodeId: episode.id,
        episodeNumber: episode.episodeNumber,
        details: {
          confirmText: guard.confirmText,
          reasons: guard.reasons,
          stats: guard.stats,
          episodeId: episode.id,
          episodeNumber: episode.episodeNumber,
        },
      });
    }
    const deleted = db.deleteDramaEpisode(episode.id);
    if (deleted)
      events.publish({
        type: "drama-episode.updated",
        entityId: episode.id,
        payload: { deleted },
      });
    res.json({ ok: true, deleted });
  });
}
