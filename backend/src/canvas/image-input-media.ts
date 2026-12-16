import crypto from "node:crypto";
import sharp from "sharp";
import type { ResolvedConfig } from "../config.js";
import type { ProductionImageInput } from "@basketikun/canvas-agent/reference-contract";
import type { CanvasImageReference } from "../engine-contract/contracts.js";
import type { ChatGptImageReference } from "../engine-contract/chatgpt-image.js";
import type { Stores } from "../stores/types.js";
import type { CanvasImageGenerationInput } from "./image-execution-plan.js";

/** Validate both at admission and again at dispatch, including on resumed tasks. */
export function prepareFrozenReferences(input: CanvasImageGenerationInput): CanvasImageGenerationInput {
  const frozen = input.params?.productionImageInput as ProductionImageInput | undefined;
  if (!frozen) return input;
  if (input.loopInputImages?.length || !Array.isArray(frozen.references) || frozen.references.length !== (input.references?.length || 0)) throw new Error("实际图片输入数量与正式参考快照不一致");
  const references = frozen.references.map((ref, index) => {
    const actual = input.references![index];
    if (actual.storageKey !== ref.storageKey || actual.dataUrl || actual.sha256 && actual.sha256 !== ref.sha256) throw new Error(`实际参考图 ${index + 1} 与正式顺序/摘要不一致`);
    return { ...actual, name: actual.name || `${ref.label} · ${ref.assetId}`, sha256: ref.sha256 };
  });
  return { ...input, references };
}

export class ImageInputMedia {
  constructor(private readonly config: ResolvedConfig, private readonly stores: Stores) {}

  /**
   * 任务只持有媒体句柄，不持有整张 base64 图片。
   * 外部调用方若只给 dataUrl，在进入任务队列前一次性落到 Backend 媒体库。
   */
  prepareReferences(
    input: CanvasImageGenerationInput,
  ): CanvasImageGenerationInput {
    if (!input.references?.length && !input.loopInputImages?.length) return input;
    const prepare = (reference: CanvasImageReference) => {
      if (
        reference.storageKey &&
        this.stores.media.meta(reference.storageKey)
      ) {
        return stripReferencePayload(reference);
      }
      // URL 是 Backend 可解析的媒体句柄，也不应再复制成 dataUrl。
      if (!reference.dataUrl && reference.url)
        return stripReferencePayload(reference);
      const match = /^data:([^;,]+);base64,(.+)$/s.exec(
        String(reference.dataUrl || ""),
      );
      if (!match)
        throw new Error(
          `参考图缺少 Backend 媒体句柄：${reference.name || reference.id || "未命名图片"}`,
        );
      const stored = this.stores.media.store(Buffer.from(match[2], "base64"), {
        name: reference.name || "reference.png",
        mimeType: reference.mimeType || match[1] || "image/png",
        category: "input",
      });
      return stripReferencePayload({
        ...reference,
        storageKey: stored.storageKey,
        url: this.stores.media.url(stored),
        mimeType: reference.mimeType || stored.mimeType,
      });
    };
    return {
      ...input,
      ...(input.references ? { references: input.references.map(prepare) } : {}),
      ...(input.loopInputImages ? { loopInputImages: input.loopInputImages.map(prepare) } : {}),
    };
  }

  async referenceDataUrl(reference: CanvasImageReference) {
    if (reference.dataUrl) return reference.dataUrl;
    const { data, mimeType } = await this.readReference(reference);
    return `data:${mimeType};base64,${data.toString("base64")}`;
  }

  async modelReference(reference: CanvasImageReference, taskId: string): Promise<CanvasImageReference> {
    const mimeType = this.stores.media.meta(reference.storageKey || "")?.mimeType || reference.mimeType || mimeFromName(reference.name);
    if (mimeType !== "image/svg+xml") return reference;
    const source = await this.readReferenceBuffer(reference);
    const storageKey = `image:svg-png-${crypto.createHash("sha256").update(source).digest("hex")}`;
    let media = this.stores.media.meta(storageKey);
    if (!media) {
      const data = await sharp(source).png().toBuffer();
      media = this.stores.media.store(data, { name: `${reference.name || "reference"}.png`, mimeType: "image/png", category: "input", storageKey });
    }
    this.stores.tasks.addEvent(taskId, "reference_rasterized", { sourceStorageKey: reference.storageKey, sourceName: reference.name, submittedStorageKey: storageKey, mimeType: "image/png" });
    return { ...reference, name: `${reference.name || "reference"}.png`, storageKey, url: this.stores.media.url(media), mimeType: "image/png", dataUrl: undefined, sha256: undefined };
  }

  async readReference(
    reference: CanvasImageReference,
  ): Promise<ChatGptImageReference> {
    const data = await this.readReferenceBuffer(reference);
    return {
      data,
      mimeType:
        reference.mimeType || mimeFromName(reference.name) || "image/png",
      name: reference.name || "reference.png",
    };
  }

  async materializeReference(reference: CanvasImageReference) {
    if (reference.storageKey) {
      const media = this.stores.media.meta(reference.storageKey);
      if (media) {
        if (reference.sha256) await this.readReferenceBuffer(reference);
        return media;
      }
    }
    const data = await this.readReferenceBuffer(reference);
    return this.stores.media.store(data, {
      name: reference.name || "reference.png",
      mimeType:
        reference.mimeType || mimeFromName(reference.name) || "image/png",
      category: "input",
    });
  }

  private async readReferenceBuffer(reference: CanvasImageReference) {
    if (reference.storageKey && this.stores.media.meta(reference.storageKey)) {
      const bytes = await this.stores.media.read(reference.storageKey);
      if (reference.sha256 && crypto.createHash("sha256").update(bytes).digest("hex") !== reference.sha256) throw new Error(`参考媒体字节在提交前变化：${reference.name || reference.storageKey}`);
      return bytes;
    }
    if (reference.sha256) throw new Error("正式批准参考必须从 Backend 归档媒体读取");
    const dataUrl = /^data:([^;,]+);base64,(.+)$/s.exec(
      String(reference.dataUrl || ""),
    );
    if (dataUrl) return Buffer.from(dataUrl[2], "base64");
    const rawUrl = String(reference.url || "");
    if (!rawUrl)
      throw new Error(
        `参考图缺少可读取地址：${reference.name || reference.id || "unknown"}`,
      );
    const url = rawUrl.startsWith("/")
      ? `${this.config.url.replace(/\/$/, "")}${rawUrl}`
      : rawUrl;
    const response = await fetch(url);
    if (!response.ok)
      throw new Error(
        `读取参考图失败（HTTP ${response.status}）：${reference.name || reference.id || "unknown"}`,
      );
    return Buffer.from(await response.arrayBuffer());
  }
}

function mimeFromName(name?: string) {
  const value = String(name || "").toLowerCase();
  if (value.endsWith(".svg")) return "image/svg+xml";
  if (value.endsWith(".jpg") || value.endsWith(".jpeg")) return "image/jpeg";
  if (value.endsWith(".webp")) return "image/webp";
  return "image/png";
}

function stripReferencePayload(
  reference: CanvasImageReference,
): CanvasImageReference {
  const { dataUrl: _dataUrl, ...handle } = reference;
  return handle;
}
