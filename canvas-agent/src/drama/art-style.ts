/**
 * 供资产提示词预览、模板撰写和显式选择画风使用。手工编辑的画布正文不可在出图派发时再追加画风。
 * 同一句风格约束已写入时不重复插入。
 */

const SUFFIX_MARK = "全片统一画风";

/** 语言只影响那句约束的措辞，不影响画风取值本身。 */
function markOf(style: string) {
    return `${SUFFIX_MARK}：${style}`;
}

export function normalizeArtStyle(style: unknown): string {
    return String(style ?? "").trim();
}

export function artStyleLine(style: unknown, language: string = "zh"): string {
    const value = normalizeArtStyle(style);
    if (!value) return "";
    return language.toLowerCase().startsWith("en")
        ? `Art style (whole series, keep consistent): ${value}`
        : `${markOf(value)}（角色、场景、道具、分镜沿用同一画风，勿混搭）`;
}

/** 把画风约束拼进提示词；没有画风就原样返回。 */
export function withArtStyle(prompt: string, style: unknown, language: string = "zh"): string {
    const value = normalizeArtStyle(style);
    const text = String(prompt ?? "");
    if (!value) return text;
    if (text.includes(markOf(value)) || text.includes(`Art style (whole series, keep consistent): ${value}`)) return text;
    const line = artStyleLine(value, language);
    return text.trim() ? `${text.trimEnd()}\n${line}` : line;
}
