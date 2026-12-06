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
