type Picture = { usage?: "first_frame" | "last_frame" };
type PromptTransform = (prompt: string, replace: (part: string) => string) => string;

/** Keep the submitted picture list and the provider prompt in the same numbering space. */
export function projectTelaPictures<T extends Picture>(refs: readonly T[], prompt: string, mode: string, outsideDialogue: PromptTransform) {
    const images: T[] = [];
    let firstFrame: T | undefined, lastFrame: T | undefined;
    const positional = (mode === "i2v" || mode === "fl2v") && !refs.some(ref => ref.usage);
    const pictureMap = refs.map((ref, index) => {
        const usage = ref.usage ?? (positional && index === 0 ? "first_frame" : positional && mode === "fl2v" && index === 1 ? "last_frame" : undefined);
        if (usage === "first_frame") {
            if (firstFrame) throw new Error("Tela H3 每段只能指定一张首帧");
            firstFrame = ref;
            return usage;
        }
        if (usage === "last_frame") {
            if (lastFrame) throw new Error("Tela H3 每段只能指定一张尾帧");
            lastFrame = ref;
            return usage;
        }
        return images.push(ref);
    });
    if ((mode === "i2v" || mode === "fl2v") && !firstFrame) throw new Error("Tela H3 所选模式需要首帧");
    if (mode === "fl2v" && !lastFrame) throw new Error("Tela H3 所选模式需要尾帧");
    const mapped = outsideDialogue(prompt, part => part.replace(/<Picture\s+(\d+)>/giu, (_, index: string) => {
        const target = pictureMap[Number(index) - 1];
        if (!target) throw new Error(`Tela H3 提示词引用不存在的 <Picture ${index}>`);
        if (target === "first_frame") return "the supplied opening frame";
        if (target === "last_frame") return "the supplied closing frame";
        return `<Picture ${target}>`;
    }));
    return { images, firstFrame, lastFrame, prompt: mapped, pictureMap };
}

export type TelaPreviewMode = boolean | "off" | "on" | "auto" | "linear" | "vae" | `${"on" | "auto" | "vae"}:fps=${number | "full" | "auto"}`;

/** Only an explicit native model field opts in; H3/Comfy's own default
 * realtimePreviewEnabled is deliberately not used for Tela. */
function telaPreviewMode(value: unknown): TelaPreviewMode | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
        const mode = value.trim().toLowerCase();
        if (["true", "1"].includes(mode)) return true;
        if (["false", "0", "none"].includes(mode)) return false;
        if (/^(off|on|auto|linear|vae)$/.test(mode)) return mode as TelaPreviewMode;
        const rate = /^(on|auto|vae):fps=(full|auto|(?:\d+(?:\.\d+)?|\.\d+))$/.exec(mode);
        if (rate && (["full", "auto"].includes(rate[2]) || Number(rate[2]) > 0 && Number(rate[2]) <= 24)) return mode as TelaPreviewMode;
    }
    throw new Error("Tela 生成中预览模式无效");
}

export type TelaFamily = "h3" | "magi2";

export function telaRequestSettings(values: Record<string, unknown>, outputSize?: string, sourceSeconds?: string, family: TelaFamily = "h3") {
    const size = outputSize ?? (family === "magi2" ? "608x352" : "1280x704");
    if (family === "magi2") {
        if (!/^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(size) || size.split("x").some(axis => Number(axis) > 4096)) {
            throw new Error(`Tela MAGI-2 不支持 ${size}：宽、高必须在 1–4096 之间`);
        }
    } else if (!/^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(size) || size.split("x").some(axis => Number(axis) % 32 !== 0)) {
        throw new Error(`Tela H3 不支持 ${size}：宽、高都必须是 32 的倍数，请修改生成尺寸`);
    }
    const number = (value: unknown, name: string, min: number, max: number, integer = true) => {
        if (value === undefined) return undefined;
        const n = typeof value === "string" && value.trim() ? Number(value) : value;
        if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
            throw new Error(`Tela H3 的 ${name} 超出支持范围`);
        }
        return n;
    };
    const seconds = number(sourceSeconds ?? values.seconds, "时长", 0.01, 120, false);
    const frames = seconds === undefined ? number(values.frames, "帧数", 5, 1024) : undefined;
    const fps = family === "magi2"
        ? number(values.fps, "帧率（1–120 fps）", 1, 120, false)
        : number(values.fps, "帧率（仅支持 24 fps）", 24, 24);
    const audio = typeof values.audio === "string" ? values.audio : undefined;
    if (audio !== undefined && !["generate", "forced", "none"].includes(audio)) throw new Error(family === "magi2" ? "Tela MAGI-2 不支持此音频模式" : "Tela H3 不支持此音频模式");
    return { size, seconds: seconds ?? (frames === undefined ? (family === "magi2" ? 1 : 6) : undefined), options: {
        frames, fps, audio, seed: number(values.seed, "种子", -1, 0xffffffff), steps: number(values.steps, "步数", 1, 100),
        negative_prompt: typeof values.negative_prompt === "string" ? values.negative_prompt : undefined,
        preview: telaPreviewMode(values.preview),
    } };
}
