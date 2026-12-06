/**
 * 参考图编号真值：编译器提交序号 > label 里的 `<Picture N>` > 「当前最大号 +1」。
 *
 * 为什么不能按数组下标兜底：视频/音频绑定和「编译视图里没有条目」的绑定一旦按下标补号，
 * 就会撞上别人的 Picture 号（实测 445 段里 102 段出现「两个参考图 2」）；正文 `@参考图 3`
 * 因此匹配不到引用条，只能灰显成「参考」。这里保证图片编号唯一、非图片不占号。
 */
export type ReferenceMediaType = "image" | "video" | "audio";

export function referenceMediaTypeOf(ref: Record<string, unknown>): ReferenceMediaType {
    const declared = String(ref.mediaType ?? "").toLowerCase();
    if (declared === "image" || declared === "video" || declared === "audio") return declared;
    const key = String(ref.storageKey ?? "") || String(ref.url ?? "") || String(ref.label ?? "");
    if (/^video:|\.(mp4|mov|webm|mkv|avi)(\?|$)/i.test(key)) return "video";
    if (/^audio:|\.(mp3|wav|m4a|aac|flac)(\?|$)/i.test(key)) return "audio";
    return "image";
}

/** label 里的 `<Picture N>` / `图 N` 编号；没有就 0。 */
export function referenceOrdinalOfLabel(label: unknown): number {
    const match = String(label ?? "").match(/<(?:Picture|Image)\s*(\d+)>|图\s*(\d+)/i);
    const n = Number(match?.[1] ?? match?.[2] ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 给每个引用分配展示编号：图片用唯一 Picture 号，视频/音频固定 0（不占号）。
 * `compiledOrdinals` 是编译视图按绑定 id 给出的提交序号（只含图片）。
 */
export function assignReferenceOrdinals(
    refs: ReadonlyArray<Record<string, unknown>>,
    compiledOrdinals?: Record<string, number> | null,
): Array<{ media: ReferenceMediaType; ordinal: number }> {
    const media = refs.map((ref) => referenceMediaTypeOf(ref));
    const ordinals = refs.map(() => 0);
    const used = new Set<number>();
    const pending: number[] = [];
    let max = 0;
    refs.forEach((ref, index) => {
        if (media[index] !== "image") return;
        const compiled = Number(compiledOrdinals?.[String(ref.id ?? "")]);
        const preferred = (Number.isFinite(compiled) && compiled > 0 ? compiled : 0) || referenceOrdinalOfLabel(ref.label);
        if (preferred > 0 && !used.has(preferred)) {
            used.add(preferred);
            ordinals[index] = preferred;
            max = Math.max(max, preferred);
        } else {
            pending.push(index);
        }
    });
    for (const index of pending) {
        max += 1;
        used.add(max);
        ordinals[index] = max;
    }
    return ordinals.map((ordinal, index) => ({ media: media[index], ordinal }));
}
