import express, { type Express } from "express";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { createVideoPosterCache, videoPosterTime } from "./video-poster.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";
import { runImageOps } from "../canvas/image-ops-run.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { CHARACTER_VOICE_COMPRESSION_THRESHOLD_BYTES, prepareCharacterVoiceUpload } from "./character-voice-compression.js";

export function registerMediaFileHttpRoutes(app: Express, { stores, events }: {
  stores: Pick<Stores, "media">;
  events: BackendEventBus;
}) {
  // ── Media ────────────────────────────────────────────────────────────
  // Whole-package preflight, before the first upload. Do not trust an old DB digest
  // for a missing/truncated backing file; the preserve-existing upload rechecks on commit.
  app.post("/media/archive/preflight", async (req, res) => {
    const files = req.body?.files;
    if (!Array.isArray(files) || files.length > 500 || files.some(file =>
      !file || typeof file.storageKey !== "string" || !file.storageKey.trim() || file.storageKey.trim() !== file.storageKey
      || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 100 * 1024 * 1024
      || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)
    )) return void res.status(400).json({ ok: false, error: "归档包含无效媒体，或文件超过单个 100 MB 的限制" });
    for (const { storageKey, bytes, sha256 } of files) {
      const stored = stores.media.meta(storageKey);
      if (!stored) continue;
      let matches = false;
      try {
        if (stored.bytes === bytes && (await fs.promises.stat(stored.filePath)).size === bytes) {
          const digest = createHash("sha256");
          for await (const chunk of fs.createReadStream(stored.filePath)) digest.update(chunk);
          matches = digest.digest("hex") === sha256;
        }
      } catch { /* existing key without readable bytes is not safe to overwrite */ }
      if (!matches) return void res.status(409).json({
        ok: false, code: "MEDIA_ARCHIVE_KEY_CONFLICT",
        error: `媒体键 ${storageKey} 在当前媒体库指向不同内容，或其原文件缺失。未上传归档文件；请选择匹配的后台或归档。`,
      });
    }
    res.json({ ok: true });
  });

  /** 上传媒体（JSON 兼容入口；新代码优先使用 /media/upload-binary） */
  app.post("/media/upload", (req, res) => {
    const body = req.body as {
      name?: string;
      dataUrl?: string;
      storageKey?: string;
      width?: number;
      height?: number;
      durationMs?: number;
      category?: "input" | "output" | "library";
    };
    if (!body.dataUrl)
      return void res
        .status(400)
        .json({ ok: false, error: "需要提供 dataUrl（base64 data URL）" });
    try {
      const media = stores.media.storeDataUrl(
        String(body.dataUrl),
        body.name || "media.bin",
        {
          storageKey: body.storageKey,
          category: body.category,
          width: body.width ?? null,
          height: body.height ?? null,
          durationMs: body.durationMs ?? null,
        },
      );
      res.status(201).json({
        ok: true,
        media: {
          storageKey: media.storageKey,
          url: stores.media.url(media),
          mimeType: media.mimeType,
          bytes: media.bytes,
          width: media.width,
          height: media.height,
          durationMs: media.durationMs,
        },
      });
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });

  /** 上传媒体二进制，避免工作流和本地素材在浏览器与后台之间转 base64。 */
  app.post(
    "/media/upload-binary",
    express.raw({ type: "*/*", limit: "100mb" }),
    (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const encodedName = String(req.headers["x-media-name"] || "media.bin");
      const name = decodeURIComponent(encodedName);
      const mimeType = String(
        req.headers["content-type"] || "application/octet-stream",
      ).split(";", 1)[0];
      const categoryHeader = String(req.headers["x-media-category"] || "input");
      const category =
        categoryHeader === "output" || categoryHeader === "library"
          ? categoryHeader
          : "input";
      const storageKeyHeader = String(
        req.headers["x-media-storage-key"] || "",
      ).trim();
      if (!body.length)
        return void res.status(400).json({ ok: false, error: "媒体内容为空" });
      try {
        const media = stores.media.store(body, {
          name,
          mimeType,
          category,
          storageKey: storageKeyHeader || undefined,
          preserveExisting: String(req.headers["x-media-preserve-existing"] || "") === "1",
          width: Number(req.headers["x-media-width"]) || null,
          height: Number(req.headers["x-media-height"]) || null,
          durationMs: Number(req.headers["x-media-duration-ms"]) || null,
        });
        res
          .status(201)
          .json({
            ok: true,
            media: {
              storageKey: media.storageKey,
              url: stores.media.url(media),
              mimeType: media.mimeType,
              bytes: media.bytes,
              width: media.width,
              height: media.height,
              durationMs: media.durationMs,
            },
          });
      } catch (error) {
        const code = (error as { code?: string } | undefined)?.code === "MEDIA_ARCHIVE_KEY_CONFLICT" ? "MEDIA_ARCHIVE_KEY_CONFLICT" : undefined;
        res
          .status(code ? 409 : 400)
          .json({
            ok: false,
            ...(code ? { code } : {}),
            error: error instanceof Error ? error.message : String(error),
          });
      }
    },
  );

  /** 角色声线上传独立入口：超过 0.5 MB 才压缩，原文件保留在媒体库。 */
  app.post(
    "/media/character-voice",
    express.raw({ type: "*/*", limit: "100mb" }),
    async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const name = decodeURIComponent(String(req.headers["x-media-name"] || "voice.wav"));
      const mimeType = String(req.headers["content-type"] || "application/octet-stream").split(";", 1)[0];
      const durationMs = Number(req.headers["x-media-duration-ms"]) || null;
      if (!body.length) return void res.status(400).json({ ok: false, error: "声线文件为空" });
      try {
        const voice = await prepareCharacterVoiceUpload(body, name, mimeType);
        const original = voice.compressed ? stores.media.store(body, { name, mimeType, category: "library", durationMs }) : null;
        const media = stores.media.store(voice.body, { name: voice.name, mimeType: voice.mimeType, category: "library", durationMs });
        res.status(201).json({ ok: true, media: {
          storageKey: media.storageKey,
          url: stores.media.url(media),
          mimeType: media.mimeType,
          bytes: media.bytes,
          width: media.width,
          height: media.height,
          durationMs: media.durationMs,
          ...(original ? { compression: {
            originalBytes: voice.originalBytes,
            originalStorageKey: original.storageKey,
            thresholdBytes: CHARACTER_VOICE_COMPRESSION_THRESHOLD_BYTES,
          } } : {}),
        } });
      } catch (error) {
        res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  );

  /** 本地图像计算：只读媒体库图片，返回差异/主色，或把裁剪结果写回媒体库。 */
  app.post("/canvas/image-ops", async (req, res) => {
    try {
      res.json(await runImageOps(stores.media, req.body || {}));
    } catch (error) {
      res.status(400).json({
        ok: false,
        code: (error as { code?: string }).code || "IMAGE_OP_FAILED",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  /** 代理读取媒体文件。视频必须支持 Range，浏览器才能按需缓冲和 seek，避免整段读入内存后播放卡顿。 */
  /** 缩略图缓存：资产库卡片只需要几百像素，不能把 2~3 MB 原图当缩略图拉。有界内存缓存，进程重启后按需重建。 */
  const mediaThumbCache = new Map<string, Buffer>();
  const MEDIA_THUMB_CACHE_LIMIT = 256;
  const mediaThumb = async (filePath: string, storageKey: string, width: number): Promise<Buffer> => {
    const cacheKey = `${storageKey}:${width}`;
    const cached = mediaThumbCache.get(cacheKey);
    if (cached) return cached;
    const data = await sharp(filePath, { failOn: "none" })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    if (mediaThumbCache.size >= MEDIA_THUMB_CACHE_LIMIT) {
      const oldest = mediaThumbCache.keys().next().value;
      if (oldest) mediaThumbCache.delete(oldest);
    }
    mediaThumbCache.set(cacheKey, data);
    return data;
  };

  const videoPosters = createVideoPosterCache();
  app.get("/media/:storageKey", async (req, res) => {
    const storageKey = decodeURIComponent(req.params.storageKey);
    const media = stores.media.meta(storageKey);
    if (!media)
      return void res.status(404).json({ ok: false, error: "media not found" });
    if (req.query.reviewSha256 !== undefined) {
      // A playback URL is version-bound: a late range request must not splice replacement media.
      try {
        if (typeof req.query.reviewSha256 !== "string" || !/^[a-f0-9]{64}$/.test(req.query.reviewSha256)
          || !/^(video|image)\//.test(media.mimeType) || selectedVideoArchiveDigest(media) !== req.query.reviewSha256) {
          res.setHeader("Cache-Control", "no-store");
          return void res.status(409).end();
        }
      } catch { return void res.status(409).end(); }
    }
    if (req.query.poster === "1") {
      if (!media.mimeType.startsWith("video/")) return void res.status(404).end();
      const milliseconds = videoPosterTime(req.query.at);
      if (milliseconds === undefined) return void res.status(400).end();
      try {
        // Legacy video keys can be reused. Invalidate when the backing file changes.
        const stat = await fs.promises.stat(media.filePath);
        const key = JSON.stringify([storageKey, media.filePath, stat.size, stat.mtimeMs, stat.ctimeMs, milliseconds]);
        const poster = await videoPosters.get(key, media.filePath, milliseconds);
        if (req.query.reviewSha256 !== undefined && selectedVideoArchiveDigest(stores.media.meta(storageKey)) !== req.query.reviewSha256) {
          res.setHeader("Cache-Control", "no-store");
          return void res.status(409).end();
        }
        res.setHeader("Cache-Control", req.query.reviewSha256 ? "no-store" : "private, max-age=300");
        res.setHeader("Content-Type", "image/webp");
        res.setHeader("Content-Length", String(poster.length));
        return void res.end(poster);
      } catch {
        // A failed poster must never fall through to a full video download.
        res.setHeader("Cache-Control", "no-store");
        return void res.status(404).end();
      }
    }
    try {
      const thumbWidth = Number(req.query.w);
      if (
        media.mimeType.startsWith("image/") && media.mimeType !== "image/svg+xml"
        && Number.isFinite(thumbWidth) && thumbWidth >= 16 && thumbWidth <= 1024
      ) {
        try {
          const thumb = await mediaThumb(media.filePath, storageKey, Math.round(thumbWidth));
          res.setHeader("Cache-Control", "private, max-age=86400");
          res.setHeader("Content-Type", "image/webp");
          res.setHeader("Content-Length", String(thumb.length));
          res.end(thumb);
          return;
        } catch {
          // 缩略图失败就回退原图，不能让卡片彻底打不开。
        }
      }
      res.setHeader("Cache-Control", req.query.reviewSha256 ? "no-store" : "private, max-age=3600");
      res.setHeader("Content-Type", media.mimeType);
      if (media.mimeType === "image/svg+xml") {
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        res.setHeader("X-Content-Type-Options", "nosniff");
      }
      res.setHeader("Accept-Ranges", "bytes");
      const bytes = fs.statSync(media.filePath).size;
      const range = req.headers.range;
      if (!range) {
        res.setHeader("Content-Length", String(bytes));
        fs.createReadStream(media.filePath).pipe(res);
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.setHeader("Content-Range", `bytes */${bytes}`);
        return void res.status(416).end();
      }
      const suffixLength = match[1] ? 0 : Number(match[2]);
      const start = match[1]
        ? Number(match[1])
        : Math.max(0, bytes - suffixLength);
      const end = match[1]
        ? match[2]
          ? Math.min(Number(match[2]), bytes - 1)
          : bytes - 1
        : bytes - 1;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start >= bytes ||
        end < start
      ) {
        res.setHeader("Content-Range", `bytes */${bytes}`);
        return void res.status(416).end();
      }
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${bytes}`);
      res.setHeader("Content-Length", String(end - start + 1));
      fs.createReadStream(media.filePath, { start, end }).pipe(res);
    } catch {
      res.status(404).json({ ok: false, error: "媒体文件丢失" });
    }
  });

  /** 删除媒体文件 */
  app.delete("/media/:storageKey", (req, res) => {
    const storageKey = decodeURIComponent(req.params.storageKey);
    if (!stores.media.meta(storageKey))
      return void res.status(404).json({ ok: false, error: "media not found" });
    res.json({ ok: true, deleted: stores.media.delete(storageKey) });
  });

  // ── runtime media（H3 ref 落地 / 兼容旧 Agent /runtime/media*） ──────
  app.post("/runtime/media", (req, res) => {
    const name = String(req.body?.name || "media.bin");
    const dataUrl = String(req.body?.dataUrl || "");
    const storageKey = req.body?.storageKey
      ? String(req.body.storageKey)
      : undefined;
    try {
      // 复用后端已有的媒体：避免把本就在后端的文件再 base64 下载→重传（H3 串 clip 的
      // previousVideo 即此情形——上一段视频后端刚生成完，前端却原路下载回来再传一次，
      // 体积暴涨触发 413）。传 storageKey 时直接返回本地路径，不再解码 dataUrl。
      if (storageKey) {
        const meta = stores.media.meta(decodeURIComponent(storageKey));
        if (!meta)
          return void res
            .status(404)
            .json({ ok: false, error: `media not found: ${storageKey}` });
        return void res.status(201).json({
          ok: true,
          media: {
            id: meta.storageKey,
            path: meta.filePath,
            name: path.basename(name),
            mimeType: meta.mimeType,
            bytes: meta.bytes,
            url: stores.media.url(meta),
          },
        });
      }
      const media = stores.media.storeDataUrl(dataUrl, name);
      res
        .status(201)
        .json({
          ok: true,
          media: {
            id: media.storageKey,
            path: media.path,
            name: path.basename(name),
            mimeType: media.mimeType,
            bytes: media.bytes,
            url: stores.media.url(media),
          },
        });
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  app.get("/runtime/media-file", (req, res) => {
    try {
      const name = String(req.query.name || req.query.file || "");
      const data = stores.media.readNamed(name);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.type("application/octet-stream").send(data);
    } catch (error) {
      res
        .status(400)
        .json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
}
