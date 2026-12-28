import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import type { RuntimeTask } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { MediaStore, TaskStore } from "../stores/types.js";
import { mediaToolPath } from "../engine-contract/media-tools.js";

/** Word-level timestamps are the only thing the calibration layer consumes; segment text stays diagnostic. */
export type TranscriptWord = {
    word: string;
    start: number;
    end: number;
    probability: number;
};

export type ClipTranscript = {
    storageKey: string;
    /** SHA of the exact video bytes consumed by FFmpeg, when requested by dialogue audit. */
    mediaSha256?: string;
    /** Real media duration, independent of the authored Shot window. */
    durationSeconds: number;
    /** A successful ffprobe stream query proved that the video has no audio stream. */
    audioTrack?: "absent";
    text: string;
    language: string;
    noSpeechProbability: number;
    words: TranscriptWord[];
    warnings: string[];
};

export type SubtitleTranscribeResult = {
    transcripts: ClipTranscript[];
    model: string;
    language: string;
    pythonPath: string;
    modelDir?: string;
};

export type SubtitleTranscribeInput = {
    storageKeys: string[];
    expectedMediaSha256?: Record<string, string>;
    model?: string;
    language?: string;
    pythonPath?: string;
    modelDir?: string;
    fp16?: boolean;
    device?: "cpu";
};

export type WhisperRuntime = {
    pythonPath: string;
    model: string;
    language: string;
    fp16: boolean;
    modelDir?: string;
    device?: "cpu";
};

const MAX_CLIPS = 64;
const WAV_BYTES_PER_SECOND = 32000; // 16 kHz, mono, signed 16-bit PCM
const COMMON_PYTHON_CANDIDATES = [
    process.env.WHISPER_PYTHON,
    process.env.COMFYUI_PYTHON,
    "D:/ComfyUIV16/python/python.exe",
    "D:/ComfyUI/python/python.exe",
    "C:/ComfyUI/python/python.exe",
].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
const COMMON_MODEL_DIR_CANDIDATES = [
    process.env.WHISPER_MODEL_DIR,
    "D:/ComfyUIV16/ComfyUI/models/stt/whisper",
    "D:/ComfyUI/models/stt/whisper",
    "C:/ComfyUI/models/stt/whisper",
].filter((value): value is string => typeof value === "string" && value.trim().length > 0);

function firstExisting(candidates: readonly string[]): string | undefined {
    return candidates.find(candidate => {
        try { return fs.statSync(candidate).isFile(); } catch { return false; }
    });
}

function firstDirectory(candidates: readonly string[]): string | undefined {
    return candidates.find(candidate => {
        try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
    });
}

/**
 * Resolve the local Whisper runtime without hard-coding one machine: explicit settings/env win,
 * then common ComfyUI installs, then bare `python`. Missing python is reported as an actionable
 * error by the task itself, never silently downgraded to fake timestamps.
 */
export function resolveWhisperRuntime(overrides: Partial<SubtitleTranscribeInput> = {}): WhisperRuntime {
    const pythonPath = (overrides.pythonPath || "").trim() || firstExisting(COMMON_PYTHON_CANDIDATES) || (process.platform === "win32" ? "python.exe" : "python3");
    const modelDir = (overrides.modelDir || "").trim() || firstDirectory(COMMON_MODEL_DIR_CANDIDATES);
    const cpu = overrides.device === "cpu" || process.env.WHISPER_DEVICE?.trim().toLowerCase() === "cpu";
    return {
        pythonPath,
        model: (overrides.model || process.env.WHISPER_MODEL || "base").trim() || "base",
        language: (overrides.language || process.env.WHISPER_LANGUAGE || "Chinese").trim() || "Chinese",
        fp16: !cpu && (typeof overrides.fp16 === "boolean" ? overrides.fp16 : String(process.env.WHISPER_FP16 || "True").toLowerCase() !== "false"),
        ...(cpu ? { device: "cpu" as const } : {}),
        ...(modelDir ? { modelDir } : {}),
    };
}

export function subtitleTranscribeCapability() {
    return { ...resolveWhisperRuntime(), ffmpeg: mediaToolPath("ffmpeg"), ffprobe: mediaToolPath("ffprobe") };
}

function num(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

/** Parse the openai-whisper `--output_format json --word_timestamps True` payload. */
export function parseWhisperJson(raw: unknown): Pick<ClipTranscript, "text" | "language" | "noSpeechProbability" | "words"> {
    const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const segments = Array.isArray(value.segments) ? value.segments : [];
    const words: TranscriptWord[] = [];
    for (const segment of segments) {
        if (!segment || typeof segment !== "object") continue;
        const list = (segment as Record<string, unknown>).words;
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
            if (!entry || typeof entry !== "object") continue;
            const word = entry as Record<string, unknown>;
            const label = String(word.word ?? "").trim();
            const { start, end } = word;
            if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) continue;
            if (!label || !(end >= start) || start < 0) continue;
            words.push({ word: label, start, end, probability: Math.max(0, Math.min(1, num(word.probability))) });
        }
    }
    const noSpeech = segments.map(segment => segment && typeof segment === "object" ? num((segment as Record<string, unknown>).no_speech_prob) : 0);
    const noSpeechProbability = noSpeech.length ? noSpeech.reduce((sum, item) => sum + item, 0) / noSpeech.length : 0;
    return {
        text: String(value.text ?? ""),
        language: String(value.language ?? ""),
        noSpeechProbability,
        words,
    };
}

/**
 * Shared external-process runner. `timeoutMs` is opt-in so long subtitle jobs keep their
 * original behaviour while short interactive transcriptions cannot hang a request forever.
 */
export function runProcess(command: string, args: readonly string[], onSpawn?: (child: ChildProcess) => void, timeoutMs?: number): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        onSpawn?.(child);
        let stdout = "", stderr = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const clearTimer = () => { if (timer) clearTimeout(timer); };
        if (timeoutMs && timeoutMs > 0) {
            timer = setTimeout(() => {
                child.kill();
                reject(new Error(`${path.basename(command)} 执行超过 ${Math.round(timeoutMs / 1000)} 秒，已终止`));
            }, timeoutMs);
        }
        child.stdout?.on("data", chunk => { stdout = (stdout + String(chunk)).slice(-64_000); });
        child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-64_000); });
        child.once("error", error => { clearTimer(); reject(error); });
        child.once("exit", code => {
            clearTimer();
            code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${path.basename(command)} 退出码 ${code}: ${stderr.slice(-600) || stdout.slice(-600)}`));
        });
    });
}

/** Produce mono PCM for Whisper on the Clip's playback clock. */
export function extractClipTranscriptionAudio(videoPath: string, wavPath: string, onSpawn?: (child: ChildProcess) => void) {
    return runProcess(mediaToolPath("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath,
        // WAV has no presentation timestamps: materialise leading gaps before Whisper assigns word times.
        "-vn", "-af", "aresample=async=1:first_pts=0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath], onSpawn);
}

export function resolveWhisperBatchScript(): string {
    const candidates = [
        path.resolve(process.cwd(), "scripts/whisper_batch.py"),
        typeof __dirname === "string" ? path.resolve(__dirname, "../../scripts/whisper_batch.py") : "",
        typeof __dirname === "string" ? path.resolve(__dirname, "../scripts/whisper_batch.py") : "",
    ].filter(Boolean);
    return candidates.find(candidate => {
        try { return fs.statSync(candidate).isFile(); } catch { return false; }
    }) || candidates[0];
}

export function buildWhisperBatchArgs(runtime: WhisperRuntime, scriptPath: string, wavPaths: readonly string[], outDir: string): string[] {
    return [scriptPath,
        "--model", runtime.model,
        "--language", runtime.language,
        "--fp16", runtime.fp16 ? "True" : "False",
        ...(runtime.device === "cpu" ? ["--device", "cpu"] : []),
        "--out-dir", outDir,
        ...wavPaths];
}

/** One Python process loads Whisper once for the whole batch and reports per-clip progress lines. */
function runWhisperBatch(runtime: WhisperRuntime, args: readonly string[], onSpawn?: (child: ChildProcess) => void,
    onProgress?: (index: number, words: number) => void, timeoutMs?: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(runtime.pythonPath, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        onSpawn?.(child);
        let stderr = "", pending = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const clearTimer = () => { if (timer) clearTimeout(timer); };
        if (timeoutMs && timeoutMs > 0) {
            timer = setTimeout(() => {
                child.kill();
                reject(new Error(`whisper_batch.py 执行超过 ${Math.round(timeoutMs / 1000)} 秒，已终止`));
            }, timeoutMs);
        }
        child.stdout?.on("data", chunk => {
            pending += String(chunk);
            const lines = pending.split(/\r?\n/);
            pending = lines.pop() || "";
            for (const line of lines) {
                try {
                    const parsed = JSON.parse(line);
                    if (Number.isInteger(parsed?.index)) onProgress?.(parsed.index, Number(parsed.words) || 0);
                } catch { /* ignore non-progress lines */ }
            }
        });
        child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-64_000); });
        child.once("error", error => { clearTimer(); reject(error); });
        child.once("exit", code => {
            clearTimer();
            code === 0 ? resolve() : reject(new Error(`whisper_batch.py 退出码 ${code}: ${stderr.slice(-600) || "未知错误"}`));
        });
    });
}

/** Backend-owned transcription tasks: real video audio -> word timestamps, never a guessed timeline. */
export class SubtitleTranscribeBackend {
    private readonly processes = new Map<string, ChildProcess>();
    private readonly executing = new Set<string>();

    constructor(private readonly tasks: TaskStore, private readonly media?: MediaStore, private readonly events?: BackendEventBus) {}

    isExecuting(id: string): boolean { return this.executing.has(id); }

    start(input: SubtitleTranscribeInput, clientTaskId: string) {
        const storageKeys = [...new Set((Array.isArray(input.storageKeys) ? input.storageKeys : []).map(String).map(item => item.trim()).filter(Boolean))];
        if (!storageKeys.length) throw new Error("字幕校准需要至少一个已生成的视频");
        if (storageKeys.length > MAX_CLIPS) throw new Error(`一次最多校准 ${MAX_CLIPS} 段视频，当前 ${storageKeys.length} 段`);
        const runtime = resolveWhisperRuntime(input);
        const expectedMediaSha256 = input.expectedMediaSha256 === undefined ? undefined : Object.fromEntries(storageKeys.map(key => {
            const sha = input.expectedMediaSha256?.[key];
            if (typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha)) throw new Error("字幕核对缺少有效归档摘要");
            return [key, sha];
        }));
        const normalized = { storageKeys, ...(expectedMediaSha256 ? { expectedMediaSha256 } : {}), model: runtime.model, language: runtime.language, ...(runtime.modelDir ? { modelDir: runtime.modelDir } : {}), pythonPath: runtime.pythonPath, fp16: runtime.fp16, ...(runtime.device ? { device: runtime.device } : {}) };
        const existing = this.tasks.get(clientTaskId);
        if (existing) {
            if (existing.kind !== "subtitle-transcribe" || JSON.stringify(existing.input) !== JSON.stringify(normalized)) throw new Error("字幕校准任务 ID 已用于不同输入");
            if (!(["queued", "running"].includes(existing.status)) || this.executing.has(existing.id)) return existing;
        }
        const task = existing || this.tasks.create(clientTaskId, "subtitle-transcribe", normalized, {});
        this.executing.add(task.id);
        void this.execute(task, normalized).catch(error => this.fail(task.id, error)).finally(() => this.executing.delete(task.id));
        return task;
    }

    cancel(id: string) {
        this.processes.get(id)?.kill();
        const task = this.tasks.cancel(id);
        this.events?.publish({ type: "task.updated", entityId: id, payload: task });
        return task;
    }

    private update(id: string, patch: { status?: "queued" | "running" | "succeeded" | "failed" | "cancelled"; progress?: number; result?: Record<string, unknown>; error?: string }) {
        const task = this.tasks.update(id, patch);
        this.events?.publish({ type: "task.updated", entityId: id, payload: task });
        return task;
    }

    private fail(id: string, error: unknown) {
        const current = this.tasks.get(id);
        if (!current || ["succeeded", "failed", "cancelled"].includes(current.status)) return;
        const message = error instanceof Error ? error.message : String(error);
        this.update(id, { status: "failed", error: message });
        this.tasks.addEvent(id, "error", { error: message });
    }

    private assertActive(id: string) {
        if (!["queued", "running"].includes(this.tasks.get(id)?.status || "")) throw new Error("字幕校准任务已停止");
    }

    private async execute(task: RuntimeTask, input: SubtitleTranscribeInput & { storageKeys: string[] }) {
        const runtime = resolveWhisperRuntime(input);
        const ffprobe = mediaToolPath("ffprobe");
        const directory = await mkdtemp(path.join(os.tmpdir(), "canvas-subtitle-transcribe-"));
        this.update(task.id, { status: "running", progress: 0.02 });
        try {
            const total = input.storageKeys.length;
            const prepared: Array<{ storageKey: string; wavPath: string; durationSeconds: number; warnings: string[]; mediaSha256?: string; audioTrack?: "absent" }> = [];
            for (const [index, storageKey] of input.storageKeys.entries()) {
                this.assertActive(task.id);
                const meta = this.media?.meta(storageKey);
                if (!meta) throw new Error(`媒体不存在或已删除：${storageKey}`);
                if (!String(meta.mimeType || "").startsWith("video/")) throw new Error(`字幕校准输入不是视频：${storageKey}`);
                const videoPath = path.join(directory, `clip-${index}.video`);
                const wavPath = path.join(directory, `clip-${index}.wav`);
                const videoBytes = await this.media!.read(storageKey);
                const expected = input.expectedMediaSha256?.[storageKey];
                const mediaSha256 = expected ? createHash("sha256").update(videoBytes).digest("hex") : undefined;
                if (expected && mediaSha256 !== expected) throw new Error(`对白核对归档内容已变化：${storageKey}`);
                await writeFile(videoPath, videoBytes);
                this.assertActive(task.id);
                const warnings: string[] = [];
                let durationSeconds = 0;
                try {
                    const probe = await runProcess(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", videoPath], child => this.processes.set(task.id, child));
                    durationSeconds = Math.max(0, Number.parseFloat(probe.stdout.trim()));
                } catch {
                    warnings.push("ffprobe 未能读取视频时长，回退到 WAV 字节长度估算");
                }
                if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) durationSeconds = 0;
                // A video-only Clip must not abort all other Clips in the batch. Only a
                // successful stream query may prove audio absence; extraction/probe failures
                // otherwise remain errors, never silence evidence.
                let audioTrack: "absent" | undefined;
                try {
                    const probe = await runProcess(ffprobe, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", videoPath],
                        child => this.processes.set(task.id, child));
                    if (!probe.stdout.trim() && durationSeconds > 0) audioTrack = "absent";
                } catch { /* Attempt extraction normally if the stream query cannot establish absence. */ }
                this.assertActive(task.id);
                if (!audioTrack) await extractClipTranscriptionAudio(videoPath, wavPath, child => this.processes.set(task.id, child));
                else warnings.push("归档视频没有音频流，未启动该段 Whisper 转录");
                this.assertActive(task.id);
                if (!durationSeconds) {
                    const wavStat = await stat(wavPath);
                    durationSeconds = Math.max(0, (wavStat.size - 44) / WAV_BYTES_PER_SECOND);
                }
                prepared.push({ storageKey, wavPath, durationSeconds, warnings, mediaSha256, ...(audioTrack ? { audioTrack } : {}) });
                this.update(task.id, { progress: 0.02 + 0.30 * ((index + 1) / total) });
            }
            const audible = prepared.filter(item => item.audioTrack !== "absent");
            if (audible.length) {
                const scriptPath = resolveWhisperBatchScript();
                const args = buildWhisperBatchArgs(runtime, scriptPath, audible.map(item => item.wavPath), directory);
                try {
                    await runWhisperBatch(runtime, args,
                        child => this.processes.set(task.id, child),
                        (index, words) => {
                            if (!["queued", "running"].includes(this.tasks.get(task.id)?.status || "")) return;
                            this.update(task.id, { progress: 0.32 + 0.66 * ((index + 1) / audible.length) });
                            this.tasks.addEvent(task.id, "progress", {
                                completed: prepared.length - audible.length + index + 1, total: prepared.length, storageKey: audible[index]?.storageKey, words,
                            });
                        },
                        Math.max(180_000, Math.min(30 * 60_000, audible.length * 120_000)));
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (/ENOENT|不是内部或外部命令|No module named whisper/i.test(message)) {
                        throw new Error(`本机 Whisper 不可用（${runtime.pythonPath}）。请设置 WHISPER_PYTHON 指向已安装 openai-whisper 的 python.exe，或在请求中传 pythonPath。原始错误：${message}`);
                    }
                    throw error;
                }
            }
            const transcripts: ClipTranscript[] = [];
            let audioIndex = 0;
            for (const item of prepared) {
                this.assertActive(task.id);
                if (item.audioTrack === "absent") {
                    transcripts.push({ storageKey: item.storageKey, ...(item.mediaSha256 ? { mediaSha256: item.mediaSha256 } : {}),
                        durationSeconds: item.durationSeconds, audioTrack: "absent", words: [], text: "", language: "", noSpeechProbability: 1, warnings: item.warnings });
                    continue;
                }
                const jsonPath = path.join(directory, `clip-${audioIndex++}.json`);
                let parsed: ReturnType<typeof parseWhisperJson>;
                try {
                    parsed = parseWhisperJson(JSON.parse(await readFile(jsonPath, "utf8")));
                } catch (error) {
                    throw new Error(`Whisper 已运行但未产出可解析的词级时间戳 JSON：${error instanceof Error ? error.message : String(error)}`);
                }
                if (!parsed.words.length) item.warnings.push("未识别到任何词级时间戳，该段将不会改写字幕时间线");
                if (parsed.noSpeechProbability > 0.5) item.warnings.push(`音频很可能不含清晰语音（no_speech_prob=${parsed.noSpeechProbability.toFixed(2)}），识别结果不可信`);
                const lowProbability = parsed.words.filter(word => word.probability < 0.2).length;
                if (parsed.words.length && lowProbability / parsed.words.length > 0.5) item.warnings.push(`${lowProbability}/${parsed.words.length} 个词置信度低于 0.2，建议换用更大的 Whisper 模型`);
                transcripts.push({ storageKey: item.storageKey, ...(item.mediaSha256 ? { mediaSha256: item.mediaSha256 } : {}), durationSeconds: item.durationSeconds, ...parsed, warnings: item.warnings });
            }
            const result: SubtitleTranscribeResult = {
                transcripts,
                model: runtime.model,
                language: runtime.language,
                pythonPath: runtime.pythonPath,
                ...(runtime.modelDir ? { modelDir: runtime.modelDir } : {}),
            };
            this.update(task.id, { status: "succeeded", progress: 1, result: { ...result } as unknown as Record<string, unknown> });
            this.tasks.addEvent(task.id, "result", { clips: transcripts.length, words: transcripts.reduce((sum, item) => sum + item.words.length, 0) });
        } finally {
            this.processes.delete(task.id);
            await rm(directory, { recursive: true, force: true });
        }
    }
}
