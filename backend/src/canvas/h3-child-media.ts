import { createHash } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import type { Stores } from "../stores/types.js";
import type { MediaFile } from "../engine-contract/contracts.js";
import { mediaStorageKey, type H3Ref, type H3RunInput, type H3Segment } from "./h3-run-input.js";
import { cleanupStoryboardCompositeDirectory, createStoryboardComposite, type StoryboardCompositePlan } from "./storyboard-composite.js";

/** One child owns its own temporary storyboard. A failed preparation must never clean up another child. */
export class H3ChildMedia {
    private compositeTempDir?: string;
    private readonly resolvedMedia = new Map<string, Promise<MediaFile>>();

    constructor(private readonly stores: Pick<Stores, "media" | "tasks">) {}

    async prepare(
        project: Record<string, unknown>, segment: H3Segment, taskMode: string, composite: StoryboardCompositePlan | null,
        imageRefs: H3Ref[], audioRefs: H3Ref[], videoRefs: H3Ref[], frozenDigests: Record<string, string> = {},
    ) {
        if (taskMode === "i2v" && imageRefs.length !== 1) throw new Error("I2V 必须且只能使用 1 张图片作为首帧");
        if (taskMode === "fl2v" && imageRefs.length !== 2) throw new Error("FL2V 必须使用 2 张图片作为首尾帧");
        if (imageRefs.length > 9) throw new Error("MiniMax H3 最多支持 9 张参考图片");
        if (videoRefs.length > 3) throw new Error("MiniMax H3 最多支持 3 段参考视频");
        let compositeImagePath = "";
        if (composite) {
            const originalCompilation = compileReferenceSubmission(project, { ...segment, taskMode });
            const sourcePaths = await Promise.all(composite.panels.map(async (panel) => {
                const reference = originalCompilation.references.find((item) => item.id === panel.bindingId);
                if (!reference) throw new Error(`合成分镜图缺少绑定图片: ${panel.bindingId}`);
                return this.resolveRef({ ...reference, type: reference.mediaType, name: reference.label } as H3Ref);
            }));
            const created = await createStoryboardComposite(composite, sourcePaths);
            this.compositeTempDir = created.directory;
            compositeImagePath = created.filePath;
        }
        const compositeMedia = compositeImagePath
            ? this.stores.media.store(await readFile(compositeImagePath), { name: "storyboard-composite.png", mimeType: "image/png", category: "input" })
            : null;
        const isCompositeRef = (ref: H3Ref) => composite && String(ref.id || ref.bindingId || "") === composite.representativeBindingId;
        const materialize = async (ref: H3Ref) => {
            const isComposite = Boolean(isCompositeRef(ref) && compositeMedia);
            const media = isComposite ? compositeMedia! : await this.archiveRef(ref);
            // The child's receipt must describe the same archived bytes that will
            // be read for provider submission, never the mutable remote URL.
            // A generated sheet is a new archive, not the representative panel's bytes.
            const digest = (!isComposite && frozenDigests[media.storageKey])
                || media.sha256 || await sha256File(media.filePath);
            return { path: media.filePath, reference: { ...ref, url: this.stores.media.url(media),
                storageKey: media.storageKey, mimeType: media.mimeType, sha256: digest } };
        };
        const [images, audios, videos] = await Promise.all([
            Promise.all(imageRefs.map(materialize)), Promise.all(audioRefs.map(materialize)), Promise.all(videoRefs.map(materialize)),
        ]);
        const actualReferences = [...images, ...videos, ...audios].map(row => row.reference);
        return { images: images.map(row => row.path), actualReferences, audioCount: audios.length, videoCount: videos.length };
    }

    async verifyFrozenReferences(input: H3RunInput, references: ReadonlyArray<{ storageKey?: string; url?: string }>) {
        for (const key of new Set(references.map(reference => String(reference.storageKey || mediaStorageKey(reference.url || "") || "")).filter(Boolean))) {
            const digest = input.runPlan?.referenceDigests?.[key];
            const media = key && this.stores.media.meta(key);
            if (digest && (!media || !fs.existsSync(media.filePath) || await sha256File(media.filePath) !== digest)) throw new Error(`参考文件在提交前已变化：${key}`);
        }
    }

    releaseAfter(taskId: string) {
        if (this.compositeTempDir) {
            void this.cleanupStoryboardCompositeWhenTerminal(taskId, this.compositeTempDir);
            this.compositeTempDir = undefined;
        }
    }

    dispose() {
        if (this.compositeTempDir) return cleanupStoryboardCompositeDirectory(this.compositeTempDir);
    }

    private async cleanupStoryboardCompositeWhenTerminal(taskId: string, directory: string) {
        while (true) {
            const task = this.stores.tasks.get(taskId);
            if (!task || ["succeeded", "failed", "cancelled"].includes(task.status)) {
                await cleanupStoryboardCompositeDirectory(directory);
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }

    /** Cache by the source locator, while preserving each distinct binding row. */
    private archiveRef(ref: H3Ref): Promise<MediaFile> {
        const key = String(ref.storageKey || mediaStorageKey(String(ref.url || "")) || "");
        const url = String(ref.url || "");
        const locator = key ? `archive:${key}` : `url:${url}`;
        const cached = this.resolvedMedia.get(locator);
        if (cached) return cached;
        const materialized = this.loadArchive(ref, key, url);
        this.resolvedMedia.set(locator, materialized);
        return materialized;
    }

    private async loadArchive(ref: H3Ref, key: string, url: string): Promise<MediaFile> {
        if (key) {
            const media = this.stores.media.meta(key);
            if (!media) throw new Error(`媒体不存在: ${key}`);
            return media;
        }
        if (!url) throw new Error(`参考条目缺少地址: ${String(ref.name || "ref")}`);
        if (url.startsWith("data:")) return this.stores.media.storeDataUrl(url, String(ref.name || "ref"), { category: "input" });
        if (/^https?:\/\//i.test(url)) {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`读取参考失败 HTTP ${response.status}: ${String(ref.name || "ref")}`);
            if (!response.body) throw new Error(`读取参考失败：响应没有媒体数据 ${String(ref.name || "ref")}`);
            return this.stores.media.storeStream(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), { name: String(ref.name || "ref"), mimeType: response.headers.get("content-type") || undefined, category: "input" });
        }
        throw new Error(`提交参考必须是已归档媒体或可归档 URL：${String(ref.name || "ref")}`);
    }

    async resolveRef(ref: H3Ref) {
        const url = String(ref.url || "");
        // Historic continuation/postprocessing accepted an existing local path.
        // This is not a provider reference and retains its original behavior.
        if (!ref.storageKey && !mediaStorageKey(url) && url && !/^(?:https?:\/\/|data:)/i.test(url)) return url;
        return (await this.archiveRef(ref)).filePath;
    }
}

async function sha256File(filePath: string) {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest("hex");
}
