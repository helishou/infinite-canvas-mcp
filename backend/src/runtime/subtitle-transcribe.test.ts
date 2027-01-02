import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { after } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const testRoot = await mkdtemp(path.join(os.tmpdir(), "canvas-transcribe-test-"));
process.env.INFINITE_CANVAS_DATA_DIR = testRoot;
process.env.INFINITE_CANVAS_MEDIA_DIR = path.join(testRoot, "media");
after(() => rm(testRoot, { recursive: true, force: true }));
const { BackendDatabase } = await import("../db.js");
const { createStores } = await import("../stores/index.js");
const { SubtitleTranscribeBackend, buildWhisperBatchArgs, extractClipTranscriptionAudio, parseWhisperJson, resolveWhisperRuntime } = await import("./subtitle-transcribe.js");

/** Shape observed from a real `python -m whisper --word_timestamps True --output_format json` run. */
const REAL_WHISPER_JSON = {
    text: "快把软件给'RE但是",
    segments: [
        {
            id: 0, start: 6.54, end: 10.08, text: "快把软件给'RE", no_speech_prob: 0.5560739,
            words: [
                { word: "快", start: 6.54, end: 7.94, probability: 0.0056 },
                { word: "把", start: 7.94, end: 9.34, probability: 0.0184 },
                { word: "软", start: 9.34, end: 10.08, probability: 0.0451 },
                { word: "件", start: 10.08, end: 10.08, probability: 0.3166 },
                { word: "给", start: 10.08, end: 10.08, probability: 0.0505 },
                { word: "'RE", start: 10.08, end: 10.08, probability: 7.5e-7 },
            ],
        },
        { id: 1, start: 10.08, end: 10.08, text: "", no_speech_prob: 0.556, words: [] },
    ],
    language: "Chinese",
};

function fixture() {
    const db = new BackendDatabase(":memory:");
    const stores = createStores(db);
    const backend = new SubtitleTranscribeBackend(stores.tasks, stores.media);
    return { db, stores, backend };
}

async function settle(stores: ReturnType<typeof createStores>, id: string) {
    let task = stores.tasks.get(id)!;
    while (["queued", "running"].includes(task.status)) {
        await new Promise(resolve => setTimeout(resolve, 20));
        task = stores.tasks.get(id)!;
    }
    return task;
}

test("parseWhisperJson keeps real word timestamps and the no-speech signal", () => {
    const parsed = parseWhisperJson(REAL_WHISPER_JSON);
    assert.equal(parsed.language, "Chinese");
    assert.equal(parsed.words.length, 6);
    assert.equal(parsed.words[0].word, "快");
    assert.equal(parsed.words[0].start, 6.54);
    assert.ok(parsed.words[0].probability < 0.01, "low-confidence recognition must stay visible");
    assert.ok(parsed.noSpeechProbability > 0.5);
});

test("parseWhisperJson drops malformed words instead of inventing timestamps", () => {
    const parsed = parseWhisperJson({ segments: [{ words: [
        { word: "好", start: 1, end: 2, probability: 0.9 },
        { word: "", start: 2, end: 3 },
        { word: "坏", start: 5, end: 4 },
        { word: "负", start: -1, end: 1 },
        { word: "没有开始", end: 1 }, { word: "伪零秒", start: null, end: 1 },
    ] }], text: "" });
    assert.equal(parsed.words.length, 1);
    assert.equal(parsed.words[0].word, "好");
    assert.equal(parseWhisperJson(null).words.length, 0);
});

test("resolveWhisperRuntime honours explicit overrides and env without hard-coding one machine", () => {
    const previous = process.env.WHISPER_MODEL;
    try {
        process.env.WHISPER_MODEL = "large-v3";
        assert.equal(resolveWhisperRuntime({}).model, "large-v3");
        assert.equal(resolveWhisperRuntime({ model: "small", language: "zh", fp16: false }).model, "small");
        assert.equal(resolveWhisperRuntime({ model: "small", language: "zh", fp16: false }).language, "zh");
        assert.equal(resolveWhisperRuntime({ model: "small", language: "zh", fp16: false }).fp16, false);
        assert.equal(resolveWhisperRuntime({ pythonPath: "C:/custom/python.exe" }).pythonPath, "C:/custom/python.exe");
    } finally {
        if (previous === undefined) delete process.env.WHISPER_MODEL; else process.env.WHISPER_MODEL = previous;
    }
});

test("start rejects empty or oversized clip lists before creating any task", () => {
    const { db, stores, backend } = fixture();
    try {
        assert.throws(() => backend.start({ storageKeys: [] }, "empty"), /至少一个已生成的视频/);
        assert.throws(() => backend.start({ storageKeys: Array.from({ length: 65 }, (_, index) => `key-${index}`) }, "oversized"), /最多校准 64 段/);
        assert.equal(stores.tasks.list({}).length, 0);
    } finally { db.close(); }
});

test("an unknown storageKey fails the task with an actionable error and never fabricates a transcript", async () => {
    const { db, stores, backend } = fixture();
    try {
        const task = backend.start({ storageKeys: ["missing-video"] }, "unknown-media");
        const final = await settle(stores, task.id);
        assert.equal(final.status, "failed");
        assert.match(String(final.error), /媒体不存在或已删除/);
        assert.equal(final.result, null);
    } finally { db.close(); }
});

test("the transcription WAV preserves a late audio track on the Clip playback clock", async () => {
    const directory = await mkdtemp(path.join(testRoot, "audio-clock-"));
    const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
    const run = promisify(execFile);
    for (const [delay, origin] of [[0, 0], [2, 0], [2, 5]]) {
        const video = path.join(directory, `source-${delay}-${origin}.mkv`);
        const wav = video + ".wav";
        await run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=32x32:r=8:d=4",
            "-itsoffset", String(delay), "-f", "lavfi", "-i", "sine=sample_rate=16000:duration=1",
            "-c:v", "ffv1", "-c:a", "pcm_s16le", "-output_ts_offset", String(origin), video]);
        // Exercise the production extractor, without starting Whisper or guessing a timestamp.
        await extractClipTranscriptionAudio(video, wav);
        const { stdout: pcm } = await run(ffmpeg, ["-v", "error", "-i", wav, "-f", "s16le", "pipe:1"], { encoding: "buffer" });
        let onset = 0;
        while (onset < pcm.length / 2 && Math.abs(pcm.readInt16LE(onset * 2)) < 100) onset++;
        assert.ok(onset < pcm.length / 2, "fixture tone must remain audible");
        assert.ok(Math.abs(onset / 16000 - delay) < 0.01, `expected ${delay}s, got ${onset / 16000}s (container origin ${origin}s)`);
    }
});

test("a missing Whisper runtime reports how to configure it, after real ffmpeg audio extraction", { timeout: 60000 }, async () => {
    const { db, stores, backend } = fixture();
    const directory = await mkdtemp(path.join(os.tmpdir(), "canvas-transcribe-fixture-"));
    try {
        const video = path.join(directory, "source.mp4");
        await promisify(execFile)(process.env.FFMPEG_PATH || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000",
            "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", video]);
        const stored = stores.media.store(await readFile(video), { name: "source.mp4", mimeType: "video/mp4" });
        const task = backend.start({ storageKeys: [stored.storageKey], pythonPath: "E:/definitely/not/a/python.exe" }, "missing-python");
        const final = await settle(stores, task.id);
        assert.equal(final.status, "failed");
        assert.match(String(final.error), /WHISPER_PYTHON/);
    } finally {
        db.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("one Whisper process receives every WAV in the batch instead of reloading the model per clip", () => {
    const args = buildWhisperBatchArgs(
        { pythonPath: "python.exe", model: "base", language: "Chinese", fp16: true },
        "scripts/whisper_batch.py", ["a.wav", "b.wav", "c.wav"], "tmp",
    );
    assert.equal(args[0], "scripts/whisper_batch.py");
    assert.deepEqual(args.slice(-3), ["a.wav", "b.wav", "c.wav"]);
    assert.equal(args.filter(item => item === "--model").length, 1, "model is loaded once for all clips");
});

test("dialogue audits verify the exact bytes before any FFmpeg or Whisper work", async () => {
    const { db, stores, backend } = fixture();
    try {
        const media = stores.media.store(Buffer.from("fixture"), {name:"proof.mp4", mimeType:"video/mp4", category:"output"});
        const sha = createHash("sha256").update("fixture").digest("hex");
        await writeFile(media.filePath, "replace");
        const task = backend.start({storageKeys:[media.storageKey], expectedMediaSha256:{[media.storageKey]:sha}}, "tampered");
        const result = await settle(stores, task.id);
        assert.equal(result.status,"failed");
        assert.match(String(result.error),/对白核对归档内容已变化/);
        assert.equal(result.result, null);
        assert.throws(()=>backend.start({storageKeys:[media.storageKey],expectedMediaSha256:{}}, "malformed"), /缺少有效归档摘要/);
    } finally { db.close(); }
});


test("real video-only archives produce explicit missing-audio evidence without launching Whisper", { timeout: 60000 }, async () => {
    const { db, stores, backend } = fixture();
    const directory = await mkdtemp(path.join(testRoot, "video-only-audit-"));
    try {
        const video = path.join(directory, "silent.mp4");
        await promisify(execFile)(process.env.FFMPEG_PATH || "ffmpeg", ["-v","error","-f","lavfi","-i","color=s=32x32:r=8:d=1","-c:v","libx264","-an",video]);
        const stored = stores.media.store(await readFile(video), {name:"silent.mp4",mimeType:"video/mp4"});
        const sha = createHash("sha256").update(await readFile(video)).digest("hex");
        const task = backend.start({storageKeys:[stored.storageKey], expectedMediaSha256:{[stored.storageKey]:sha}, pythonPath:"/never/launch/whisper"}, "video-only");
        const result = await settle(stores, task.id);
        assert.equal(result.status,"succeeded");
        const transcripts = result.result?.transcripts as Array<{storageKey:string; mediaSha256:string; durationSeconds:number; audioTrack:string; words:unknown[]}>;
        assert.equal(transcripts[0].storageKey,stored.storageKey);
        assert.equal(transcripts[0].mediaSha256,sha);
        assert.equal(transcripts[0].audioTrack,"absent");
        assert.equal(transcripts[0].durationSeconds,1);
        assert.deepEqual(transcripts[0].words,[]);
    } finally {
        db.close();
        await rm(directory, {recursive:true,force:true});
    }
});

test("explicit CPU automatic review cannot use GPU or half precision", () => {
    const runtime = resolveWhisperRuntime({device:"cpu", fp16:true});
    assert.equal(runtime.fp16,false);
    assert.equal(runtime.device,"cpu");
    const args=buildWhisperBatchArgs(runtime,"whisper_batch.py",["a.wav"],"tmp");
    assert.equal(args[args.indexOf("--device")+1],"cpu");
    assert.equal(args[args.indexOf("--fp16")+1],"False");
});
