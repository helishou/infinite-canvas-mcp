/**
 * 从执行引擎 `comfyui2api/src/runtime/video-concat.ts` 落地到画布。
 * 这类能力属于画布自身（视频拼接、直连渠道上游 API、模型 id 解析），
 * 放在画布内可以不再依赖引擎包；引擎侧改动时需手工同步。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { engineDirs } from "./dirs.js";
import type { RuntimeTask } from "./contracts.js";
import type { TaskStore } from "./contracts.js";
import type { MediaStore } from "./contracts.js";
import type { EngineEventBus } from "./events.js";
import { mediaToolPath } from "./media-tools.js";

export function validateVideoTrimRange(start: unknown, end: unknown) {
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        throw new Error("视频裁剪时间无效：开始时间必须大于等于 0，结束时间必须大于开始时间");
    }
    return { start, end };
}

export type ConcatProbe = { width: number; height: number; duration: number; hasAudio: boolean; videoDuration?: number; audioDuration?: number; frameDuration?: number; containerStart?: number; videoStart?: number; audioStart?: number };
export type DeliveryFrame = {width: number; height: number};
export type VerifiedSequence = {frame?: DeliveryFrame; nativeFrames: DeliveryFrame[]};
const validFrame = (f: DeliveryFrame) => !!f && [f.width,f.height].every(x => Number.isSafeInteger(x) && x > 0);

function verifySequenceOutput(output: ConcatProbe, inputs: ConcatProbe[], durations: number[], spec: VerifiedSequence) {
    const target = spec.frame ?? inputs[0], total = durations.reduce((a,b) => a+b,0);
    const close = (n?: number) => typeof n === "number" && n > 0 && Math.abs(n-total) <= 1/30 + 0.002;
    if (!output.hasAudio || output.width !== target.width || output.height !== target.height ||
        ![output.duration,output.videoDuration,output.audioDuration].every(close)) throw new Error("成片 ffprobe 实测尺寸、音轨或时长不符，未采用");
    const ms = (s: number) => Math.round(s*1000);
    return {version: 1, timelinePolicy: "preserve-container-clock" as const, width: output.width,height: output.height,durationMs: ms(output.duration),hasAudio:true,
        plannedDurationMs: ms(total),videoDurationMs: ms(output.videoDuration!),audioDurationMs: ms(output.audioDuration!),
        sourceMedia: inputs.map((p,i) => ({width:p.width,height:p.height,durationMs:ms(p.duration),videoDurationMs:p.videoDuration ? ms(p.videoDuration) : null,
            audioDurationMs:p.audioDuration?ms(p.audioDuration):null,hasAudio:p.hasAudio,plannedDurationMs:ms(durations[i]),
            containerStartMs:p.containerStart===undefined?null:ms(p.containerStart),videoStartMs:p.videoStart===undefined?null:ms(p.videoStart),
            audioStartMs:p.audioStart===undefined?null:ms(p.audioStart)}))};
}

/**
 * 顺序拼接按调用方给出的剪辑时间轴对齐。整集合成以选中原片的归档实测秒数为准；
 * 显式裁剪工具可以传入更短的目标。不要在这里把实测时长换回生成请求的计划秒数。
 *
 * 各路的尺寸/帧率/SAR 统一到首路（或 longEdge），缺少音轨的段补静音，
 * 实际比声明短的段用末帧补足——保证 concat 的输入规格一致。
 */
export function buildTrimmedConcatArgs(input: {
    inputs: string[];
    durations: number[];
    probes: ConcatProbe[];
    longEdge: number;
    output: string;
    verification?: VerifiedSequence;
    cropNativePadding?: boolean;
}): string[] {
    const { inputs, durations, probes } = input;
    const first = probes[0] || { width: 0, height: 0, duration: 0, hasAudio: false };
    const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
    const longEdge = input.longEdge;
    const width = input.verification?.frame?.width ?? (longEdge > 0 && first.width && first.height
        ? even(first.width >= first.height ? longEdge : (longEdge * first.width) / first.height)
        : even(first.width || 864));
    const height = input.verification?.frame?.height ?? (longEdge > 0 && first.width && first.height
        ? even(first.width >= first.height ? (longEdge * first.height) / first.width : longEdge)
        : even(first.height || 480));
    const args = ["-hide_banner", "-loglevel", "error", "-y"];
    if (input.verification) args.push("-filter_complex_threads", "2");
    const silences: string[] = [];
    inputs.forEach((file, index) => {
        const target = Math.max(0, Number(durations[index]) || 0);
        if (target > 0) args.push("-t", target.toFixed(3));
        if (input.verification) args.push("-threads", "1");
        args.push("-i", file);
    });
    // All source video inputs precede any generated silence: filter input indices stay stable.
    inputs.forEach((_, index) => {
        const target = Math.max(0, Number(durations[index]) || 0);
        const probe = probes[index];
        if (!probe?.hasAudio && target > 0) {
            args.push("-f", "lavfi", "-t", target.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo");
            silences[index] = `[${inputs.length + silences.filter(Boolean).length}:a]`;
        }
    });
    const filters: string[] = [];
    let elapsed = 0, frames = 0;
    inputs.forEach((_, index) => {
        const target = Math.max(0, Number(durations[index]) || 0);
        const probe = probes[index] || { width: 0, height: 0, duration: 0, hasAudio: false };
        const crop = input.verification && input.cropNativePadding !== false && (probe.width === width || probe.height === height) && probe.width >= width && probe.height >= height
            && probe.width - width < 32 && probe.height - height < 32;
        const chain = [
            ...(crop ? [`crop=${width}:${height}`] : []),
            `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
            `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
            "setsar=1",
            // Input timestamps share the demuxer clock (FFmpeg shifts container start to 0).
            // Pad a late first video frame on that clock rather than advancing its contents.
            "fps=30:start_time=0",
            "setpts=PTS-STARTPTS",
        ];
        const short = target > 0 && probe.duration > 0 ? target - probe.duration : 0;
        const nextFrame = Math.round((elapsed += target) * 30);
        const segmentFrames = nextFrame - frames;
        frames = nextFrame;
        if (input.verification) {
            if (segmentFrames < 1) throw new Error("分段不足一个交付帧");
            chain.push("tpad=stop_mode=clone:stop=-1", `trim=end_frame=${segmentFrames}`, "setpts=PTS-STARTPTS");
        } else if (short > 0.05) chain.push(`tpad=stop_mode=clone:stop_duration=${short.toFixed(3)}`);
        filters.push(`[${index}:v]${chain.join(",")}[v${index}]`);
        // Align to the same input clock before resetting timestamps for concat. first_pts=0
        // inserts opening silence for delayed audio and trims negative priming samples.
        const audioChain = ["aresample=48000:async=1:first_pts=0", "aformat=sample_fmts=fltp:channel_layouts=stereo", "asetpts=PTS-STARTPTS", "apad"];
        if (target > 0) audioChain.push(`atrim=0:${(input.verification ? segmentFrames / 30 : target).toFixed(6)}`);
        filters.push(`${silences[index] || `[${index}:a]`}${audioChain.join(",")}[a${index}]`);
    });
    filters.push(`${inputs.map((_, index) => `[v${index}][a${index}]`).join("")}concat=n=${inputs.length}:v=1:a=1[outv][outa]`);
    args.push(
        "-filter_complex", filters.join(";"),
        "-map", "[outv]", "-map", "[outa]",
        ...(input.verification ? ["-threads", "2"] : []), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", input.output,
    );
    return args;
}

/** Conservative Windows CreateProcessW UTF-16 bound; account for quotes and
 * worst-case escape expansion without relying on cmd.exe or shell quoting. */
export function windowsCommandBound(executable: string, args: string[]) {
    return [executable, ...args].reduce((count, arg) => count + 3 + arg.length + (arg.match(/[\\"]/g)?.length ?? 0), 1);
}

/** Keep the exact generated graph and all numbered inputs; only change transport. */
export async function fileBackedConcatArgs(args: string[], graphFile: string, flag: "-/filter_complex" | "-filter_complex_script") {
    const index = args.indexOf("-filter_complex");
    if (index < 0 || !args[index+1]) throw new Error("缺少视频合成滤镜");
    await writeFile(graphFile, args[index+1], {encoding:"utf8", flag:"wx", mode:0o600});
    return [...args.slice(0,index),flag,graphFile,...args.slice(index+2)];
}

/** Backend 的 FFmpeg 视频拼接与裁剪服务；任务状态统一写入 TaskStore。 */
export class VideoConcatBackend {
    private readonly processes = new Map<string, ChildProcess>();
    private readonly executing = new Set<string>();
    private filterFileFlag?: Promise<"-/filter_complex" | "-filter_complex_script">;
    constructor(private readonly tasks: TaskStore, private readonly ffmpeg = mediaToolPath("ffmpeg"), private readonly events?: EngineEventBus, private readonly media?: MediaStore) {}
    /** 拼接布局：sequence = 首尾相接；adaptive 根据首路视频方向选用横向或纵向并排。 */
    private static layout(value: unknown): "sequence" | "hstack" | "vstack" | "adaptive" { return value === "hstack" || value === "vstack" || value === "adaptive" ? value : "sequence"; }
    status() { return new Promise<{ available: boolean; path: string; error?: string }>((resolve) => { const child = spawn(this.ffmpeg, ["-version"], { stdio: "ignore" }); child.once("error", (error) => resolve({ available: false, path: this.ffmpeg, error: error.message })); child.once("exit", (code) => resolve({ available: code === 0, path: this.ffmpeg, ...(code === 0 ? {} : { error: `ffmpeg exited with ${code}` }) })); }); }
    async run(videos: string[], output = "", longEdge: number | "auto" = "auto", clientTaskId?: string, parentTaskId?: string, layout: unknown = "sequence", durations?: number[], verification?: VerifiedSequence) {
        if (!videos.length) throw new Error("视频拼接至少需要一个视频"); if (videos.some((file) => !file.trim())) throw new Error("视频输入无效");
        const mode = VideoConcatBackend.layout(layout);
        if (["hstack", "vstack", "adaptive"].includes(mode) && videos.length < 2) throw new Error("并排拼接至少需要两个视频");
        // 任务回执和实际合成必须使用相同时间轴，包含归档中的小数秒。
        const clipDurations = Array.isArray(durations) && durations.length === videos.length
            ? durations.map((value) => Math.max(0, Number(value) || 0))
            : [];
        const existing = clientTaskId ? this.tasks.get(clientTaskId) : null;
        const params = { output, longEdge, layout: mode, ...(verification ? { verification } : {}), ...(parentTaskId ? { parentTaskId } : {}) };
        const input = { videos, ...(clipDurations.length ? { durations: clipDurations } : {}) };
        if (verification && (!this.media || !clientTaskId || !!output || mode !== "sequence" || verification.nativeFrames.length !== videos.length
            || !verification.nativeFrames.every(validFrame) || clipDurations.length !== videos.length || !clipDurations.every(n => n > 0 && Number.isFinite(n))
            || (verification.frame && (!validFrame(verification.frame) || verification.frame.width % 2 || verification.frame.height % 2)))) throw new Error("整集交付规格或冻结时长无效");
        if (existing && (existing.kind !== "video-concat" || !isDeepStrictEqual(existing.input,input)
            || existing.params.output !== output || existing.params.longEdge !== longEdge || existing.params.layout !== mode || existing.params.parentTaskId !== parentTaskId
            || !isDeepStrictEqual(existing.params.verification,verification))) throw new Error("合成任务 ID 已绑定不同输入或交付规格");
        if (existing && (!["queued", "running"].includes(existing.status) || this.executing.has(existing.id))) return existing;
        const task = existing || (clientTaskId ? this.tasks.create(clientTaskId, "video-concat", input, params) : this.tasks.create("video-concat", input, params));
        this.executing.add(task.id); void this.execute(task).catch((error) => this.fail(task.id, error)).finally(() => this.executing.delete(task.id)); return task;
    }
    /** Startup may complete an already archived, measured concat without
     * authorizing any new FFmpeg execution or touching an explicit output path. */
    async recoverArchived(taskId: string): Promise<boolean> {
        const task = this.tasks.get(taskId);
        if (!task || task.kind !== "video-concat" || !["queued", "running"].includes(task.status)
            || task.params.output || task.params.layout !== "sequence" || !task.params.verifiedArchive || !this.media) return false;
        const key = "video:verified-final-" + crypto.createHash("sha256").update(task.id).digest("hex");
        if (!this.media.meta(key)) return false;
        if (this.executing.has(taskId)) return true;
        this.executing.add(taskId);
        try { await this.execute(task, true); }
        catch (error) { this.fail(taskId, error); }
        finally { this.executing.delete(taskId); }
        return true;
    }
    async trim(storageKey: string, start: number, end: number, clientTaskId: string, parentTaskId: string) {
        validateVideoTrimRange(start, end);
        if (!this.media?.meta(storageKey)?.mimeType.startsWith("video/")) throw new Error("视频裁剪输入不是已归档的视频");
        const existing = this.tasks.get(clientTaskId);
        if (existing && (existing.kind !== "video-trim" || existing.input.storageKey !== storageKey || existing.params.start !== start || existing.params.end !== end || existing.params.parentTaskId !== parentTaskId)) {
            throw new Error("视频裁剪任务 ID 已用于不同输入");
        }
        if (existing && (!["queued", "running"].includes(existing.status) || this.executing.has(existing.id))) return existing;
        const task = existing || this.tasks.create(clientTaskId, "video-trim", { storageKey }, { start, end, parentTaskId });
        this.executing.add(task.id);
        void this.executeTrim(task).catch((error) => this.fail(task.id, error)).finally(() => this.executing.delete(task.id));
        return task;
    }

    async extractAudio(storageKey: string, name: string, clientTaskId: string, projectId: string, nodeId: string) {
        if (!storageKey || !this.media?.meta(storageKey)?.mimeType.startsWith("video/")) throw new Error("音频提取输入不是已归档的视频");
        const existing = this.tasks.get(clientTaskId);
        if (existing && (existing.kind !== "video-audio-extract" || existing.input.storageKey !== storageKey || existing.input.projectId !== projectId || existing.input.nodeId !== nodeId || existing.params.name !== name)) {
            throw new Error("音频提取任务 ID 已用于不同输入");
        }
        if (existing && (!(["queued", "running"].includes(existing.status)) || this.executing.has(existing.id))) return existing;
        const task = existing || this.tasks.create(clientTaskId, "video-audio-extract", { storageKey, projectId, nodeId }, { name });
        this.executing.add(task.id);
        void this.executeAudioExtract(task).catch((error) => this.fail(task.id, error)).finally(() => this.executing.delete(task.id));
        return task;
    }

    private async executeAudioExtract(task: RuntimeTask) {
        this.update(task.id, { status: "running", progress: 0.05 });
        const directory = await mkdtemp(path.join(os.tmpdir(), "canvas-video-audio-"));
        try {
            const storageKey = String(task.input.storageKey || "");
            const input = path.join(directory, "input-video");
            const output = path.join(directory, "extracted-audio.mp3");
            await writeFile(input, await this.media!.read(storageKey));
            this.assertActive(task.id);
            const info = await this.probe(input);
            this.assertActive(task.id);
            if (!info.hasAudio) throw new Error("视频不包含可提取的音频轨道");
            await this.spawnFfmpeg(task.id, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-id3v2_version", "3", output]);
            this.assertActive(task.id);
            const baseName = path.basename(String(task.params.name || "video")).replace(/\.[^.]+$/, "") || "video";
            const stored = await this.media!.storeStream(createReadStream(output), {
                name: `${baseName}.mp3`, mimeType: "audio/mpeg", category: "output",
                durationMs: info.duration > 0 ? Math.round(info.duration * 1000) : undefined,
            });
            const media = { url: this.media!.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, bytes: stored.bytes, durationMs: stored.durationMs };
            this.update(task.id, { status: "succeeded", progress: 1, result: { media } });
            this.tasks.addEvent(task.id, "result", { media });
        } finally {
            this.processes.delete(task.id);
            await rm(directory, { recursive: true, force: true });
        }
    }

    private assertActive(id: string) {
        if (!["queued", "running"].includes(this.tasks.get(id)?.status || "")) throw new Error("媒体处理任务已停止");
    }

    private async executeTrim(task: RuntimeTask) {
        this.update(task.id, { status: "running", progress: 0.05 });
        const directory = await mkdtemp(path.join(os.tmpdir(), "canvas-video-trim-"));
        try {
            const input = path.join(directory, "input.mp4");
            const output = path.join(directory, "output.mp4");
            await writeFile(input, await this.media!.read(String(task.input.storageKey)));
            this.assertActive(task.id);
            const info = await this.probe(input);
            this.assertActive(task.id);
            const { start, end } = validateVideoTrimRange(task.params.start, task.params.end);
            if (!info.duration || start >= info.duration || end > info.duration + 0.001) throw new Error("视频裁剪范围超出视频时长，或无法读取视频时长（需要 ffprobe）");
            const duration = Math.min(end, info.duration) - start;
            await this.spawnFfmpeg(task.id, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(start), "-i", input,
                "-t", String(duration), "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast",
                "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", output]);
            this.assertActive(task.id);
            const stored = await this.media!.storeStream(createReadStream(output), { name: "video-trim.mp4", mimeType: "video/mp4", category: "output",
                width: Math.ceil(info.width / 2) * 2, height: Math.ceil(info.height / 2) * 2, durationMs: Math.round(duration * 1000) });
            const media = { url: this.media!.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType,
                width: stored.width, height: stored.height, durationMs: stored.durationMs };
            this.update(task.id, { status: "succeeded", progress: 1, result: { media, start, end } });
            this.tasks.addEvent(task.id, "result", { media, start, end });
        } finally {
            this.processes.delete(task.id);
            await rm(directory, { recursive: true, force: true });
        }
    }
    cancel(id: string) {
        this.processes.get(id)?.kill();
        const task = this.tasks.cancel(id);
        this.events?.publish({ type: "task.updated", entityId: id, payload: task });
        return task;
    }
    private async execute(task: RuntimeTask, archivedOnly = false) {
        this.update(task.id, { status: "running", progress: 0.05 });
        const temporaryFiles: string[] = [];
        let ownedOutput = "";
        let inputDirectory = "";
        try {
            const verification = task.params.verification as VerifiedSequence | undefined;
            // Ordinary formal sequence assembly also needs a stable archive key:
            // a crash after its media INSERT but before task success must not re-encode it.
            // Keep explicit output paths and unmeasured generic concat on the legacy path.
            const measuredSequence = !task.params.output && task.params.layout === "sequence"
                && Array.isArray(task.input.durations) && (task.input.durations as number[]).every(d => Number.isFinite(d) && d > 0)
                && (task.input.durations as number[]).length === (task.input.videos as string[]).length;
            const key = verification || measuredSequence ? "video:verified-final-" + crypto.createHash("sha256").update(task.id).digest("hex") : undefined;
            const prior = key ? this.media?.meta(key) : null;
            if (prior) {
                const checkpoint = task.params.verifiedArchive as {sha256?: string; proof?: ReturnType<typeof verifySequenceOutput>} | undefined;
                if (!checkpoint?.proof || !prior.sha256 || checkpoint.sha256 !== prior.sha256 || prior.mimeType !== "video/mp4"
                    || checkpoint.proof.width !== prior.width || checkpoint.proof.height !== prior.height || checkpoint.proof.durationMs !== prior.durationMs
                    || !(prior.bytes > 0) || (await stat(prior.filePath)).size !== prior.bytes) throw new Error("成片归档与原任务核验记录不一致");
                const digest = crypto.createHash("sha256");
                for await (const chunk of createReadStream(prior.filePath)) digest.update(chunk);
                if (digest.digest("hex") !== checkpoint.sha256) throw new Error("成片归档文件校验和已变化");
                const result = {longEdge: task.params.longEdge, layout:"sequence", technicalVerification:{...checkpoint.proof,sha256:prior.sha256},
                    media:{url:this.media!.url(prior),storageKey:prior.storageKey,mimeType:prior.mimeType,filename:"episode.mp4"}};
                this.assertActive(task.id);
                this.update(task.id,{status:"succeeded",progress:1,result}); this.tasks.addEvent(task.id,"result",result);
                return;
            }
            if (archivedOnly) throw new Error("原合成归档已缺失，未重新合成");
            let proof: ReturnType<typeof verifySequenceOutput> | undefined;
            // The exact bytes inspected must also be what FFmpeg reads. Snapshot
            // one archive at a time so multi-episode assembly cannot multiply RAM.
            inputDirectory = await mkdtemp(path.join(os.tmpdir(), "canvas-concat-inputs-"));
            const inputs: string[] = [];
            for (const [index,value] of (task.input.videos as string[]).entries()) {
                this.assertActive(task.id);
                inputs.push(await this.resolveInput(value, inputDirectory, index, Boolean(verification)));
            }
            const requestedOutput = String(task.params.output || "");
            const output = requestedOutput || path.join(engineDirs().mediaDir, `video-concat-${crypto.randomUUID()}.mp4`);
            if (!requestedOutput && this.media) ownedOutput = output;
            await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
            const requestedLayout = VideoConcatBackend.layout(task.params.layout);
            let layout: "sequence" | "hstack" | "vstack" = requestedLayout === "adaptive"
                ? "hstack"
                : requestedLayout;
            if (requestedLayout === "adaptive") {
                const firstVideo = await this.probe(inputs[0]);
                layout = firstVideo.width > 0 && firstVideo.height > 0 && firstVideo.width > firstVideo.height ? "vstack" : "hstack";
            }
            if (layout === "hstack") await this.runHstackFfmpeg(task.id, inputs, output, Number(task.params.longEdge) || 0);
            else if (layout === "vstack") await this.runVstackFfmpeg(task.id, inputs, output, Number(task.params.longEdge) || 0);
            else {
                const durations = Array.isArray(task.input.durations) ? task.input.durations.map((value) => Number(value) || 0) : [];
                if (durations.length === inputs.length && durations.some((value) => value > 0)) {
                    const sources = await this.runSequenceTrimmedFfmpeg(task.id, inputs, output, Number(task.params.longEdge) || 0, durations, inputDirectory, verification);
                    if (sources.spec) proof = verifySequenceOutput(await this.probe(output),sources.probes,durations,sources.spec);
                } else {
                    const concatList = path.join(os.tmpdir(), `video-concat-${crypto.randomUUID()}.txt`);
                    await writeFile(concatList, inputs.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
                    temporaryFiles.push(concatList);
                    await this.runFfmpeg(task.id, concatList, output, Number(task.params.longEdge) || 0);
                }
            }
            this.assertActive(task.id);
            let expectedSha256: string | undefined;
            if (proof) {
                const digest = crypto.createHash("sha256");
                for await (const chunk of createReadStream(output)) digest.update(chunk);
                this.assertActive(task.id);
                expectedSha256 = digest.digest("hex");
                this.update(task.id,{params:{verifiedArchive:{sha256:expectedSha256,proof}}});
            }
            const archiveKey = proof ? key : undefined;
            const stored = this.media ? await this.media.storeStream(createReadStream(output), { name: archiveKey ? "episode.mp4" : path.basename(output), mimeType: "video/mp4", category: "output",
                localAssembledVideo: true, ...(expectedSha256 ? {expectedSha256} : {}),
                ...(proof ? {width:proof.width,height:proof.height,durationMs:proof.durationMs} : {}), ...(archiveKey ? {storageKey:archiveKey} : {}) }) : null;
            this.assertActive(task.id);
            const result = { ...(stored && proof ? {technicalVerification:{...proof,sha256:stored.sha256}} : {}), ...(requestedOutput ? { path: output } : {}), longEdge: task.params.longEdge, layout, ...(stored ? { media: { url: this.media!.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, filename: path.basename(output) } } : {}) };
            this.update(task.id, { status: "succeeded", progress: 1, result });
            this.tasks.addEvent(task.id, "result", result);
        } finally {
            this.processes.delete(task.id);
            await Promise.all(temporaryFiles.map((file) => rm(file, { force: true })));
            if (ownedOutput) await rm(ownedOutput, { force: true });
            if (inputDirectory) await rm(inputDirectory, { recursive: true, force: true });
        }
    }
    private async resolveInput(value: string, directory: string, index: number, verification: boolean) {
        const archive = this.media?.meta(value);
        if (!archive) {
            if (!verification) { try { await access(value); return value; } catch {} }
            throw new Error(`视频输入不存在或未完整归档：${value}`);
        }
        if (!archive.mimeType.startsWith("video/") || !archive.bytes || (verification && !/^[a-f0-9]{64}$/.test(archive.sha256 || "")))
            throw new Error("原分段媒体未完整归档：" + value);
        // Legacy ordinary inputs may have no recorded SHA. Do not invent proof.
        // A present digest is mandatory to match, not merely a size hint.
        const file = path.join(directory, `clip-${index}.mp4`);
        const hash = crypto.createHash("sha256");
        let bytes = 0;
        const inspect = new Transform({ transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length;
            hash.update(chunk);
            done(null, chunk);
        } });
        await pipeline(createReadStream(archive.filePath), inspect, createWriteStream(file,{flags:"wx"}));
        if (bytes !== archive.bytes || (archive.sha256 && hash.digest("hex") !== archive.sha256)) {
            throw new Error("原分段归档内容已变化：" + value);
        }
        return file;
    }
    private runFfmpeg(taskId: string, list: string, output: string, longEdge: number) {
        const scale = longEdge > 0 ? ["-vf", `scale='if(gte(iw,ih),${longEdge},-2)':'if(gte(iw,ih),-2,${longEdge})'`] : [];
        const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, ...scale, "-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart", output];
        return this.spawnFfmpeg(taskId, args);
    }
    /** 顺序拼接 + 按段声明时长裁齐（见 buildTrimmedConcatArgs 的契约说明）。 */
    private async runSequenceTrimmedFfmpeg(taskId: string, inputs: string[], output: string, longEdge: number, durations: number[], inputDirectory: string, verification?: VerifiedSequence) {
        const probes = await Promise.all(inputs.map((file) => this.probe(file)));
        if (verification) for (const [i,p] of probes.entries()) {
            const expected = verification.nativeFrames[i];
            if (!p.width || !p.height || !p.duration) throw new Error("ffprobe 无法读取原分段 " + (i+1));
            if (p.width !== expected.width || p.height !== expected.height) throw new Error(`分段 ${i+1} 原生规格实测 ${p.width}×${p.height}，计划 ${expected.width}×${expected.height}`);
            if (!p.videoDuration || !p.frameDuration || Math.abs(p.videoDuration - durations[i]) > p.frameDuration + 0.001)
                throw new Error(`分段 ${i+1} 视频流实测 ${p.videoDuration || 0}s，计划 ${durations[i]}s`);
        }
        // A fully specified timeline can be verified even for ordinary assembly.
        // Explicit trim lengths remain legal; only hosted delivery checks that source lengths equal the frozen requests.
        const even = (value:number) => Math.max(2,Math.round(value/2)*2);
        const first = probes[0];
        const usable = durations.every(d=>Number.isFinite(d)&&d>0) && probes.every(p=>p.width>0&&p.height>0&&p.duration>0&&p.videoDuration);
        const spec = verification ?? (usable ? {
            nativeFrames:probes.map(p=>({width:p.width,height:p.height})),
            frame:{width:even(longEdge>0 ? (first.width>=first.height ? longEdge : longEdge*first.width/first.height) : first.width),
                height:even(longEdge>0 ? (first.width>=first.height ? longEdge*first.height/first.width : longEdge) : first.height)},
        } : undefined);
        const inline = buildTrimmedConcatArgs({ inputs, durations, probes, longEdge, output, verification:spec, cropNativePadding:Boolean(verification) });
        // The private input snapshot directory is already protected and removed by execute().
        // Long episodes otherwise exceed CreateProcessW before FFmpeg starts.
        const flag = await this.concatFilterFileFlag();
        const args = await fileBackedConcatArgs(inline, path.join(inputDirectory,"timeline-filter.txt"), flag);
        this.assertActive(taskId);
        await this.spawnFfmpeg(taskId, args);
        return {probes,spec};
    }
    /**
     * 横向并排（hstack）多路视频：所有格子等高、保持各自宽高比，短片用末帧补齐到最长时长，
     * 音轨取第一路（对比弹窗里第一路才是有声的源视频）。
     * `longEdge` 在此布局下表示**每格的目标高度**；自动模式按输入视频中的最大高度，较小视频等比放大。
     */
    private async runHstackFfmpeg(taskId: string, inputs: string[], output: string, cellHeight: number) {
        const probes = await Promise.all(inputs.map((file) => this.probe(file)));
        const maxInputHeight = Math.max(...probes.map((probe) => probe.height), 0);
        const targetHeight = cellHeight > 0 ? cellHeight : maxInputHeight || 720;
        const height = Math.max(2, Math.ceil(targetHeight / 2) * 2);
        const total = Math.max(...probes.map((probe) => probe.duration), 0);
        const parts = inputs.map((_, index) => {
            // hstack 要求各格尺寸/帧率/时基一致，因此每路统一到 fps=30 + AVTB 时基；
            // scale=-2:H 保持各自宽高比只固定高度；tpad 让短片停在末帧补到最长时长。
            const chain = [`scale=-2:${height}`, "setsar=1", "fps=30", "settb=AVTB", "setpts=PTS-STARTPTS"];
            const pad = total - (probes[index]?.duration || 0);
            if (pad > 0.05) chain.push(`tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)}`);
            return `[${index}:v]${chain.join(",")}[v${index}]`;
        });
        const filter = [...parts, `${inputs.map((_, index) => `[v${index}]`).join("")}hstack=inputs=${inputs.length}[out]`].join(";");
        const args = ["-hide_banner", "-loglevel", "error", "-y", ...inputs.flatMap((file) => ["-i", file]), "-filter_complex", filter, "-map", "[out]", "-map", "0:a?", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-c:a", "aac", "-movflags", "+faststart", output];
        await this.spawnFfmpeg(taskId, args);
    }
    /** Vertical comparison stack: equal cell widths, preserved aspect ratios and first-input audio. */
    private async runVstackFfmpeg(taskId: string, inputs: string[], output: string, cellWidth: number) {
        const probes = await Promise.all(inputs.map((file) => this.probe(file)));
        const maxInputWidth = Math.max(...probes.map((probe) => probe.width), 0);
        const targetWidth = cellWidth > 0 ? cellWidth : maxInputWidth || 720;
        const width = Math.max(2, Math.ceil(targetWidth / 2) * 2);
        const total = Math.max(...probes.map((probe) => probe.duration), 0);
        const parts = inputs.map((_, index) => {
            const chain = [`scale=${width}:-2`, "setsar=1", "fps=30", "settb=AVTB", "setpts=PTS-STARTPTS"];
            const pad = total - (probes[index]?.duration || 0);
            if (pad > 0.05) chain.push(`tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)}`);
            return `[${index}:v]${chain.join(",")}[v${index}]`;
        });
        const filter = [...parts, `${inputs.map((_, index) => `[v${index}]`).join("")}vstack=inputs=${inputs.length}[out]`].join(";");
        const args = ["-hide_banner", "-loglevel", "error", "-y", ...inputs.flatMap((file) => ["-i", file]), "-filter_complex", filter, "-map", "[out]", "-map", "0:a?", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-c:a", "aac", "-movflags", "+faststart", output];
        await this.spawnFfmpeg(taskId, args);
    }
    /** 读视频宽高与时长；ffprobe 缺失或解析失败时返回 0，由调用方走安全默认。 */
    private probe(file: string): Promise<ConcatProbe> {
        const binary = mediaToolPath("ffprobe");
        const args = ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file];
        return new Promise((resolve) => {
            const child = spawn(binary, args, { stdio: ["ignore", "pipe", "ignore"] });
            let stdout = "";
            const timer = setTimeout(() => { child.kill(); resolve({width:0,height:0,duration:0,hasAudio:false}); }, 15000);
            child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
            child.once("error", () => {clearTimeout(timer); resolve({ width: 0, height: 0, duration: 0, hasAudio: false });});
            child.once("close", (code) => {
                clearTimeout(timer);
                try {
                    if (code !== 0) throw new Error("ffprobe");
                    type Stream = {codec_type?:string;width?:number;height?:number;duration?:string;start_time?:string;duration_ts?:number;time_base?:string;tags?:{DURATION?:string};avg_frame_rate?:string;r_frame_rate?:string};
                    const parsed = JSON.parse(stdout) as {streams?: Stream[];format?:{duration?:string;start_time?:string}};
                    const video = parsed.streams?.find(s=>s.codec_type === "video"), audio = parsed.streams?.find(s=>s.codec_type === "audio");
                    const ratio = (s?: string) => {const [n,d] = String(s || "").split("/").map(Number);return d && n>0 ? n/d : 0;};
                    const seconds = (s?: Stream) => {
                        if (Number(s?.duration) > 0) return Number(s!.duration);
                        if (s?.duration_ts && ratio(s.time_base)) return s.duration_ts*ratio(s.time_base);
                        const tag = String(s?.tags?.DURATION || "").split(":").map(Number);
                        return tag.length === 3 ? tag[0]*3600+tag[1]*60+tag[2] : 0;
                    };
                    const fps = ratio(video?.avg_frame_rate) || ratio(video?.r_frame_rate);
                    const start = (value?: string) => value !== undefined && Number.isFinite(Number(value)) ? Number(value) : undefined;
                    resolve({width:Number(video?.width)||0,height:Number(video?.height)||0,duration:Number(parsed.format?.duration)||0,hasAudio:!!audio,
                        videoDuration:seconds(video),audioDuration:seconds(audio),frameDuration:fps>0 ? 1/fps : 0,
                        containerStart:start(parsed.format?.start_time),videoStart:start(video?.start_time),audioStart:start(audio?.start_time)});
                } catch { resolve({ width: 0, height: 0, duration: 0, hasAudio: false }); }
            });
        });
    }
    private concatFilterFileFlag() {
        return this.filterFileFlag ??= new Promise<"-/filter_complex" | "-filter_complex_script">((resolve, reject) => {
            // Inspect the installed executable's own option help, not a hard-coded version.
            execFile(this.ffmpeg, ["-hide_banner","-h","full"], {maxBuffer: 8*1024*1024, timeout:15000}, (error, stdout, stderr) => {
                if (error) { this.filterFileFlag = undefined; reject(error); return; }
                const help = stdout + stderr;
                resolve(help.includes("-/filter_complex") || !help.includes("-filter_complex_script") ? "-/filter_complex" : "-filter_complex_script");
            });
        });
    }
    private spawnFfmpeg(taskId: string, args: string[]) {
        if (process.platform === "win32" && windowsCommandBound(this.ffmpeg,args) > 32767)
            return Promise.reject(new Error("视频合成输入路径过长，超过 Windows 进程参数限制；未启动 FFmpeg"));

        return new Promise<void>((resolve, reject) => {
            const child = spawn(this.ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
            this.processes.set(taskId, child);
            let stderr = "";
            child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
            child.once("error", reject);
            child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg 失败（${code}）：${stderr.trim().slice(0, 1000)}`)));
        });
    }
    private update(id: string, patch: Parameters<TaskStore["update"]>[1]) { const task = this.tasks.update(id, patch); this.events?.publish({ type: task.status === "succeeded" ? "task.completed" : task.status === "failed" ? "task.failed" : "task.updated", entityId: id, payload: task }); return task; }
    private fail(id: string, error: unknown) { if (this.tasks.get(id)?.status === "cancelled") return; const message = error instanceof Error ? error.message : String(error); this.update(id, { status: "failed", error: message }); this.tasks.addEvent(id, "error", { error: message }); }
}
