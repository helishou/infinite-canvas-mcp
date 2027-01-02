import assert from "node:assert/strict";
import test from "node:test";
import { buildTrimmedConcatArgs } from "./video-concat.js";

const probe = (duration: number, hasAudio = true, width = 864, height = 480) => ({ width, height, duration, hasAudio });

test("按段声明时长逐路裁剪：每路 -t 在 -i 之前，输出用 filter concat", () => {
    const args = buildTrimmedConcatArgs({
        inputs: ["a.mp4", "b.mp4"],
        durations: [10.208, 13],
        probes: [probe(10.833), probe(13.667)],
        longEdge: 0,
        output: "out.mp4",
    });
    const joined = args.join(" ");
    assert.match(joined, /-t 10\.208 -i a\.mp4/);
    assert.match(joined, /-t 13\.000 -i b\.mp4/);
    assert.match(joined, /concat=n=2:v=1:a=1\[outv\]\[outa\]/);
    assert.match(joined, /atrim=0:10\.208/);
    assert.equal(args[args.length - 1], "out.mp4");
});

test("实际比声明短：末帧补足到声明时长", () => {
    const args = buildTrimmedConcatArgs({
        inputs: ["a.mp4"],
        durations: [13],
        probes: [probe(12.2)],
        longEdge: 0,
        output: "out.mp4",
    });
    assert.match(args.join(" "), /tpad=stop_mode=clone:stop_duration=0\.800/);
});

test("缺音轨的段补静音输入，且 concat 只用补进来的那路音轨", () => {
    const args = buildTrimmedConcatArgs({
        inputs: ["mute.mp4", "sound.mp4"],
        durations: [5, 6],
        probes: [probe(5.2, false), probe(6.1, true)],
        longEdge: 0,
        output: "out.mp4",
    });
    const joined = args.join(" ");
    assert.match(joined, /-f lavfi -t 5\.000 -i anullsrc=r=48000:cl=stereo/);
    assert.match(joined, /\[2:a\]aresample=48000[^;]*\[a0\]/, "补进来的静音输入下标要接给第 0 段");
    assert.match(joined, /\[1:a\]aresample=48000[^;]*\[a1\]/);
});

test("longEdge 指定时按长边等比缩放并 pad 成统一尺寸", () => {
    const args = buildTrimmedConcatArgs({
        inputs: ["a.mp4"],
        durations: [5],
        probes: [probe(5, true, 864, 480)],
        longEdge: 1280,
        output: "out.mp4",
    });
    const joined = args.join(" ");
    assert.match(joined, /scale=1280:712:force_original_aspect_ratio=decrease/);
    assert.match(joined, /pad=1280:712:\(ow-iw\)\/2:\(oh-ih\)\/2/);
});

test("64-clip Windows timeline uses identical graph file below CreateProcessW limit", async () => {
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileBackedConcatArgs, windowsCommandBound } = await import("./video-concat.js");
    const dir = await mkdtemp(join(tmpdir(), "concat-64-"));
    try {
        const inputs = Array.from({length:64}, (_,i) => "C:\\Users\\user\\AppData\\Local\\Temp\\" + "long 路径 ".repeat(12) + "clip-" + i + ".mp4");
        const probes = inputs.map((_,i) => probe(8,i%4!==0,64,48));
        const inline = buildTrimmedConcatArgs({inputs,probes,durations:inputs.map(()=>8),longEdge:0,output:"out.mp4", verification:{nativeFrames:probes}});
        const executable = "C:\\tools\\ffmpeg.exe";
        assert.ok(windowsCommandBound(executable,inline)>32767);
        const index = inline.indexOf("-filter_complex");
        for (const flag of ["-/filter_complex","-filter_complex_script"] as const) {
            const graph = join(dir,flag === "-/filter_complex" ? "modern.txt" : "legacy.txt");
            const args = await fileBackedConcatArgs(inline,graph,flag);
            assert.equal(await readFile(graph,"utf8"),inline[index+1]);
            assert.deepEqual(args,[...inline.slice(0,index),flag,graph,...inline.slice(index+2)]);
            assert.ok(windowsCommandBound(executable,args)<32767);
        }
    } finally { await rm(dir,{recursive:true,force:true}); }
});
