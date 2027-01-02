import type { CompiledReference } from "./reference-contract.js";
import { noDialogue } from "./h3-subject-map.js";

/** 手写整段提示词写入前，按本段实际参考绑定把缺失的 <Picture N> 标签补进正文（权威编译边界）。
 *  只补确实绑定的图片槽位（顺序=referenceOrder→绑定数组序→编译 ordinal）；已存在的标签原样保留，
 *  重复写入不重复插入。无图片绑定或模式为 T2V 时不注入（T2V 本就不提交参考素材）。
 *  补不齐（编译引用缺媒体等）时返回原样，交由体检/编译校验明确报错，不伪造标签指向不存在的绑定。 */
export function ensurePictureTagsForBindings(prompt: string, references: CompiledReference[]): string {
    const text = String(prompt || "");
    const images = references.filter(reference => reference.mediaType === "image")
        .sort((a, b) => a.ordinal - b.ordinal);
    if (!images.length) return text;
    const outsideDialogue = noDialogue(text);
    const missing = images.filter(reference => !new RegExp(`<Picture\\s+${reference.ordinal}\\s*>`, "i").test(outsideDialogue));
    if (!missing.length) return text;
    const legend = missing.map(reference => `<Picture ${reference.ordinal}> ${String(reference.label || "").replace(/^\s*<Picture\s+\d+>\s*/, "").trim() || "参考图"}`).join("；");
    const header = `参考图对应：${legend}。`;
    return text.trim() ? `${header}\n${text}` : header;
}

// Drop only an exact generated legend. Real citations in the body still require a binding.
export function withoutGeneratedLegend(text: string, refs: CompiledReference[]) {
    if (!text.startsWith("参考图对应：")) return text;
    const newline = text.indexOf("\n");
    const body = newline < 0 ? "" : text.slice(newline + 1);
    return ensurePictureTagsForBindings(body, refs) === text ? body : text;
}
