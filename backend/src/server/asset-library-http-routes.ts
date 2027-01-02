import { ASSET_LIBRARY_PATH, ASSET_LIBRARY_ITEM_ROUTE, ASSET_LIBRARY_BATCH_PATH, ASSET_LIBRARY_FOLDERS_PATH, assetBatchEnvelopeSchema, assetWriteContextSchema, ASSET_WRITE_RECEIPT_ROUTE } from "@basketikun/canvas-agent/asset-library-api";
import { commandFingerprint } from "../canvas/collaboration.js";
import type { Response, Express } from "express";
import { assetConsumers, sourceOf, libraryWriteReceipt, replayLibraryWrite, type AssetWriteCommand } from "../canvas/drama-asset-library.js";
import type { Asset, AssetFolder } from "../db.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";
import { redactInlineMedia } from "../engine-contract/redact-inline-media.js";
import type { BackendDatabase } from "../db.js";

export function registerAssetLibraryHttpRoutes(app: Express, { db, stores, events }: {
  db: BackendDatabase;
  stores: Pick<Stores, "assets">;
  events: BackendEventBus;
}) {
  // ── Assets ───────────────────────────────────────────────────────────
  app.get(ASSET_LIBRARY_PATH, (req, res) => {
    if (req.query.view === "summary") {
      return void res.json({ ok: true, ...db.listAssetsPage({ kind: req.query.kind as string | undefined, folderId: req.query.folderId as string | undefined, dramaId: req.query.dramaId as string | undefined, keyword: req.query.keyword as string | undefined, page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 20 }) });
    }
    const kind = req.query.kind as string | undefined;
    const folderId = req.query.folderId as string | undefined;
    const dramaId = req.query.dramaId as string | undefined;
    res.json({
      ok: true,
      assets: stores.assets.list({ kind, folderId, dramaId }),
      folders: stores.assets.folders(),
    });
  });
  app.get(ASSET_LIBRARY_ITEM_ROUTE, (req, res) => {
    const asset = db.getAsset(String(req.params.id));
    if (!asset) return void res.status(404).json({ ok: false, code: "ASSET_NOT_FOUND", error: "素材不存在" });
    res.json({ ok: true, asset });
  });
  app.post(ASSET_LIBRARY_BATCH_PATH, (req, res) => {
    const parsed = assetBatchEnvelopeSchema.safeParse(req.body);
    if (!parsed.success)
      return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "素材命令参数不完整" });
    const body = parsed.data;
    try {
      const receipt = db.commitMcpAssetCommand({ operationId: body.operationId, tool: body.tool, request: body.request, assets: body.assets as unknown as Asset[] });
      const assetIds = Array.isArray(receipt.assetIds) ? receipt.assetIds.map(String) : [];
      if (receipt.replayed === false) for (const id of assetIds) {
        const asset = db.getAsset(id);
        if (asset) events.publish({ type: "asset.updated", entityId: id, payload: redactInlineMedia(asset) });
      }
      res.json(receipt);
    } catch (error) {
      const value = error as Error & { code?: string };
      res.status(value.code === "OPERATION_ID_REUSED" ? 409 : 400).json({ ok: false, code: value.code || "MCP_COMMAND_REJECTED", error: value.message });
    }
  });
  app.put(ASSET_LIBRARY_PATH, (req, res) => {
    const body = req.body as { assets?: Asset[]; folders?: AssetFolder[] };
    const assets = Array.isArray(body.assets)
      ? body.assets.filter(
          (a): a is Asset =>
            a && typeof a === "object" && !Array.isArray(a) && !!a.id,
        )
      : [];
    const folders = Array.isArray(body.folders)
      ? body.folders.filter(
          (f): f is AssetFolder =>
            f && typeof f === "object" && !Array.isArray(f) && !!f.id,
        )
      : [];
    stores.assets.replaceAll(assets, folders);
    const result = {
      assets: stores.assets.list(),
      folders: stores.assets.folders(),
    };
    events.publish({ type: "asset.updated", payload: result });
    res.json({ ok: true, ...result });
  });
  const assetError = (res: Response, error: unknown) => {
    const value = error as Error & { code?: string; consumers?: unknown; conflictTargets?: unknown; committed?: boolean; assetId?: string; operationId?: string };
    res.status(value.code === "ASSET_RECEIPT_TARGET_MISSING" ? 410 : ["FIELD_CONFLICT", "ASSET_IN_USE", "OPERATION_ID_REUSED", "ASSET_SOURCE_CHANGED", "SHARED_SOURCE_AMBIGUOUS", "SHARED_SOURCE_CONFLICT"].includes(value.code || "") ? 409 : 400)
      .json({ ok: false, code: value.code || "INVALID_ASSET", error: value.message, consumers: value.consumers, conflictTargets: value.conflictTargets, committed: value.committed, assetId: value.assetId, operationId: value.operationId });
  };
  // Read-only recovery never copies a stale asset snapshot back into the library.
  app.get(ASSET_WRITE_RECEIPT_ROUTE, (req, res) => {
    const operationId = String(req.params.operationId);
    const receipt = libraryWriteReceipt(db, operationId);
    if (!receipt || receipt.otherCommand) return void res.status(404).json({ ok: false, code: "ASSET_RECEIPT_NOT_FOUND", error: "未找到此素材写入回执" });
    const asset = db.getAsset(receipt.assetId!);
    res.json({ ok: true, operationId, committed: true, assetId: receipt.assetId, source: receipt.source,
      currentTargetExists: Boolean(asset), currentSource: sourceOf(asset) });
  });
  const sendWrite = (res: Response, result: Asset, operationId: string | undefined, replayed: boolean, status: number) => {
    if (!replayed) events.publish({ type: "asset.updated", entityId: result.id, payload: result });
    const source = sourceOf(result);
    res.status(status).json({ ok: true, asset: result, operationId, replayed,
      ...(source ? { source, sourceRevision: db.getCanvasProjectRevision(source.sourceProjectId) } : {}) });
  };
  const verifyContext = (body: Record<string, unknown>) => {
    if (body.operationId === undefined) return;
    assetWriteContextSchema.parse(body);
  };
  app.post(ASSET_LIBRARY_PATH, (req, res) => {
    const { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, expectedFields, createOnly, creationIntent, ...asset } = req.body;
    if (!asset?.id) return void res.status(400).json({ ok: false, error: "asset.id 必填" });
    try {
      verifyContext(req.body);
      const replay = operationId && replayLibraryWrite(db, operationId, commandFingerprint(req.body));
      if (replay) return void sendWrite(res, replay, operationId, true, 201);
      const current = db.getAssetRecord(asset.id);
      if (sourceOf(current) && asset.dramaId !== undefined && asset.dramaId !== current?.dramaId)
        throw new Error("共享资产剧目归属请使用单项编辑入口；拒绝旧资产列表覆盖共享来源");
      let replayed = false;
      const result = db.upsertAsset(asset as Asset, { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, createOnly: createOnly === true, creationIntent, request: req.body, onReplay: () => { replayed = true; } } as AssetWriteCommand);
      sendWrite(res, result, operationId, replayed, 201);
    } catch (error) { assetError(res, error); }
  });
  app.patch(ASSET_LIBRARY_ITEM_ROUTE, (req, res) => {
    const { operationId, canvasSource, discardLocal, resolveConflicts, assetBase, expectedFields, createOnly, creationIntent, ...patch } = req.body;
    try {
      verifyContext(req.body);
      if (creationIntent !== undefined) throw new Error("创建意图仅适用于新建素材");
      const id = String(req.params.id);
      if (patch.id !== undefined && patch.id !== id) throw new Error("请求中的素材 ID 与路径不一致");
      const request = { ...req.body, id };
      const replay = operationId && replayLibraryWrite(db, operationId, commandFingerprint(request));
      if (replay) return void sendWrite(res, replay, operationId, true, 200);
      const current = stores.assets.get(id);
      if (!current) return void res.status(404).json({ ok: false, code: "ASSET_NOT_FOUND", error: "素材不存在" });
      if (expectedFields !== undefined) {
        if (!expectedFields || typeof expectedFields !== "object" || Array.isArray(expectedFields)) throw new Error("素材字段基线无效");
        const allowed = new Set(["kind","title","data","coverUrl","tags","folderId","dramaId","note","source","metadata"]);
        const conflicts = Object.keys(expectedFields).filter(key => {
          if (!allowed.has(key) || !Object.hasOwn(patch,key)) throw new Error("素材字段基线必须对应修改字段");
          const live = (current as unknown as Record<string,unknown>)[key];
          return commandFingerprint(live ?? null) !== commandFingerprint(expectedFields[key] ?? null)
            && commandFingerprint(live ?? null) !== commandFingerprint(patch[key] ?? null);
        });
        if (conflicts.length && resolveConflicts !== "local") throw Object.assign(new Error("素材相同字段已变化："+conflicts.join("、")), {code:"FIELD_CONFLICT",conflictTargets:conflicts});
      }
      const contentBase = assetBase ? {
        title: Object.hasOwn(patch,"title") ? assetBase.title : current.title,
        data: Object.hasOwn(patch,"data") ? assetBase.data : current.data,
      } : undefined;
      const result = db.upsertAsset({ ...current, ...patch, id: current.id, updatedAt: new Date().toISOString() }, { operationId, canvasSource, discardLocal, resolveConflicts, assetBase:contentBase, request });
      sendWrite(res, result, operationId, false, 200);
    } catch (error) { assetError(res, error); }
  });
  app.delete(ASSET_LIBRARY_ITEM_ROUTE, (req, res) => {
    try {
      const source = sourceOf(db.getAssetRecord(req.params.id));
      if (source && !assetConsumers(db, source).length && (req.query.sourceProjectId !== source.sourceProjectId || req.query.sourceNodeId !== source.sourceNodeId))
        throw Object.assign(new Error("资产已成为共享来源，请刷新资产库后再删除"), { code: "ASSET_SOURCE_CHANGED" });
      const deleted = stores.assets.delete(req.params.id);
      events.publish({ type: "asset.updated", entityId: req.params.id, payload: { deleted } });
      res.json({ ok: true, deleted });
    } catch (error) { assetError(res, error); }
  });

  // ── Asset folders ────────────────────────────────────────────────────
  app.post(ASSET_LIBRARY_FOLDERS_PATH, (req, res) => {
    const { expectedName, createOnly, ...folder } = req.body as AssetFolder & {expectedName?:string;createOnly?:boolean};
    if (!folder?.id)
      return void res.status(400).json({ ok: false, error: "folder.id 必填" });
    const existing=stores.assets.folders().find(item=>item.id===folder.id);
    if ((createOnly && existing) || (expectedName !== undefined && (!existing || (existing.name!==expectedName && existing.name!==folder.name))))
      return void res.status(409).json({ok:false,code:"FIELD_CONFLICT",error:"文件夹已变化，请刷新后重试"});
    const result = stores.assets.upsertFolder(expectedName !== undefined && existing ? {...existing,name:folder.name} : folder);
    events.publish({
      type: "asset.updated",
      entityId: result.id,
      payload: result,
    });
    res.status(201).json({ ok: true, folder: result });
  });
  app.delete(`${ASSET_LIBRARY_FOLDERS_PATH}/:id` as const, (req, res) => {
    const result = db.deleteAssetFolderWithContents(req.params.id);
    events.publish({ type: "asset.updated", payload: { folders: result.folders, movedAssetIds: result.movedAssetIds } });
    res.json({ ok: true, deleted: result.deleted, folders: result.folders });
  });
}
