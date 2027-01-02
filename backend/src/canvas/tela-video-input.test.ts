import assert from "node:assert/strict";
import test from "node:test";
import { projectTelaPictures, telaRequestSettings } from "./tela-video-input.js";

const transform = (prompt: string, replace: (part: string) => string) =>
    prompt.split(/(".*?")/u).map((part, index) => index % 2 ? part : replace(part)).join("");
const first = { id: "first", usage: "first_frame" as const };
const last = { id: "last", usage: "last_frame" as const };
const scene = { id: "scene" }, subject = { id: "subject" };

test("Tela anchors do not occupy reference slots; dialogue stays untouched", () => {
    const projected = projectTelaPictures([scene, first, subject, last], 'Actor <Picture 3> moves from <Picture 2> to <Picture 4> and says "<Picture 3>".', "ref2va", transform);
    assert.deepEqual(projected.images, [scene, subject]);
    assert.deepEqual(projected.pictureMap, [1, "first_frame", 2, "last_frame"]);
    assert.equal(projected.firstFrame, first);
    assert.equal(projected.lastFrame, last);
    assert.equal(projected.prompt, 'Actor <Picture 2> moves from the supplied opening frame to the supplied closing frame and says "<Picture 3>".');
});

test("Tela only uses positional anchors in modes which explicitly require them", () => {
    const images = [{ ...scene, usage: undefined }, { ...subject, usage: undefined }];
    assert.deepEqual(projectTelaPictures(images, "<Picture 2>", "ref2va", transform).images, images);
    assert.equal(projectTelaPictures(images, "<Picture 2>", "fl2v", transform).lastFrame, images[1]);
    assert.throws(() => projectTelaPictures([first], "", "fl2v", transform), /需要尾帧/);
    assert.throws(() => projectTelaPictures([first, first], "", "ref2va", transform), /只能指定一张首帧/);
    assert.throws(() => projectTelaPictures([first], "<Picture 2>", "ref2va", transform), /不存在/);
});

test("Tela source timing wins and unsupported dimensions fail before submission", () => {
    assert.equal(telaRequestSettings({ seconds: 3, frames: 73, seed: 42 }, "1280x704", "7").seconds, 7);
    assert.equal(telaRequestSettings({ seconds: 3, frames: 73 }, "1280x704").options.frames, undefined);
    assert.equal(telaRequestSettings({ frames: 73 }).options.frames, 73);
    assert.equal(telaRequestSettings({ frames: 73 }).seconds, undefined);
    assert.throws(() => telaRequestSettings({}, "1920x1080"), /32 的倍数/);
    assert.throws(() => telaRequestSettings({ fps: 25 }), /24 fps/);
});

test("Tela MAGI-2 accepts 1–120 fps and non-32-aligned sizes while H3 stays strict", () => {
    const magi = (values: Record<string, unknown>, size?: string) => telaRequestSettings(values, size, undefined, "magi2");
    assert.equal(magi({}, "864x480").size, "864x480");
    assert.equal(magi({ fps: 25 }, "608x352").options.fps, 25);
    assert.equal(magi({ fps: "12.5" }).options.fps, 12.5);
    assert.equal(magi({}).seconds, 1);
    assert.equal(magi({ fps: 24 }, "864x480").options.fps, 24);
    assert.throws(() => magi({}, "4097x480"), /4096/);
    assert.throws(() => magi({}, "864"), /不支持/);
    assert.throws(() => magi({ fps: 0 }), /帧率/);
    assert.throws(() => magi({ fps: 121 }), /帧率/);
    // H3 keeps its existing protocol.
    assert.throws(() => telaRequestSettings({ fps: 25 }, "864x480"), /24 fps|32 的倍数/);
    assert.equal(telaRequestSettings({}, "864x480").size, "864x480");
});

test("Tela preview is explicit opt-in with native mode, never inherits the Comfy default", () => {
    assert.equal(telaRequestSettings({ realtimePreviewEnabled: true }).options.preview, undefined);
    assert.equal(telaRequestSettings({}).options.preview, undefined);
    for (const mode of [true, false, "off", "on", "auto", "linear", "vae", "on:fps=4", "auto:fps=8", "vae:fps=12", "on:fps=full", "auto:fps=auto", "vae:fps=2.5", "vae:fps=.25"] as const) {
        assert.equal(telaRequestSettings({ preview: mode }).options.preview, mode);
    }
    for (const [mode, expected] of [["1", true], ["none", false], ["true", true], ["false", false], ["0", false]] as const)
        assert.equal(telaRequestSettings({ preview: mode }).options.preview, expected);
    for (const invalid of ["banana", 1, "linear:fps=2", "vae:fps=0", "on:fps=-1", "on:fps=25", "vae:fps=2:fps=3", "https://example.invalid/decoder"]) {
        assert.throws(() => telaRequestSettings({ preview: invalid }), /预览模式无效/);
    }
});
