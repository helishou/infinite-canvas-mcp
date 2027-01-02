import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { extractLastVideoFrame, inspectTailFrame } from "./tail-frame.js";
import { mediaToolPath } from "./media-tools.js";

const ffmpeg = mediaToolPath("ffmpeg");
const hasFfmpeg = spawnSync(ffmpeg, ["-version"]).status === 0;
const run = (args: string[], input?: Buffer) => execFileSync(ffmpeg, [
    "-nostdin", "-hide_banner", "-loglevel", "error", ...args,
], { input });
const [red, green, blue] = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
function frames(colors: number[][]): Buffer {
    return Buffer.from(colors.flatMap(rgb => Array.from({ length: 4 * 4 }, () => rgb).flat()));
}
const rgbInput = ["-f", "rawvideo", "-pix_fmt", "rgb24", "-s:v", "4x4", "-r", "60", "-i", "pipe:0"];
const output = ["-c:v", "ffv1", "-threads:v", "1"];
const pixels = (png: Buffer) => run(["-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], png);

test("tail extraction returns the final displayed picture, not the first frame in the last 50ms", { skip: !hasFfmpeg }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "tail-frame-cfr-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "60fps.mkv");
    // Two seconds, multiple keyframes, a distinguishable last sample and a different penultimate one.
    run([...rgbInput, ...output, file], frames([...Array(118).fill(red), green, blue]));
    const old = run(["-sseof", "-0.05", "-i", file, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
    assert.notDeepEqual(old, frames([blue]), "fixture must expose the old near-EOF sample");
    assert.deepEqual(pixels(await extractLastVideoFrame(file)), frames([blue]));
});

test("sparse VFR and an audio stream extending past video EOF still use the last video picture", { skip: !hasFfmpeg }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "tail-frame-vfr-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "variable.mkv");
    run([...rgbInput, "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=5", "-map", "1:a", "-map", "0:v",
        "-vf", "setpts='if(eq(N,0),0,if(eq(N,1),3,90))'", "-fps_mode", "passthrough", ...output, "-c:a", "pcm_s16le", file],
    frames([blue, red, green]));
    assert.deepEqual(pixels(await extractLastVideoFrame(file)), frames([green]));
});

test("a one-frame clip works; an audio-only, corrupt or missing input never yields a tail", { skip: !hasFfmpeg }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "tail-frame-errors-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "one.mkv");
    run([...rgbInput, ...output, file], frames([red]));
    assert.deepEqual(pixels(await extractLastVideoFrame(file)), frames([red]));
    const audio = path.join(dir, "tone.wav");
    run(["-f", "lavfi", "-i", "sine=duration=0.05", audio]);
    const damaged = path.join(dir, "broken.mp4");
    writeFileSync(damaged, "unusable video file");
    for (const input of [audio, damaged, path.join(dir, "absent.mp4")]) {
        await assert.rejects(extractLastVideoFrame(input), /截取尾帧失败/);
    }
});

test("B-frame reordering retains the last displayed image, rather than the last encoded packet", { skip: !hasFfmpeg }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "tail-frame-bframes-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "reordered.mp4");
    run([...rgbInput, "-c:v", "mpeg4", "-bf", "2", "-g", "30", "-q:v", "2", "-threads:v", "1", file],
        frames([...Array(121).fill(blue), red, green, red, green]));
    // Independent reference: decode every display frame sequentially to RGB without timestamp-based sampling.
    const decoded = run(["-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
    const size = 4 * 4 * 3;
    assert.notDeepEqual(decoded.subarray(-size), decoded.subarray(-2 * size, -size));
    assert.deepEqual(pixels(await extractLastVideoFrame(file)), decoded.subarray(-size));
});

test("tail inspection only rejects complete black frames, not dark colored scenes or single visible details", async () => {
    const png = (values: number[]) => sharp(Buffer.from(values), { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer();
    assert.equal(await inspectTailFrame(await png(Array(12).fill(0))), "black");
    assert.equal(await inspectTailFrame(await png(Array(12).fill(1))), "visible");
    assert.equal(await inspectTailFrame(await png([0,0,0,0,0,0,0,0,0,0,0,1])), "visible");
    await assert.rejects(inspectTailFrame(Buffer.from("corrupt PNG")), /无法解码/);
});
