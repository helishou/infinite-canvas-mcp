/** 角色档案 identity 字段的读取：别名与单独风格的唯一解析入口（资产库/造型页共用口径）。 */
export type CastExtra = {
    aliasNames?: string[];
    aliases?: string[];
    canonicalName?: string;
    imageStyleId?: string;
    imageStyleName?: string;
    imageStylePrompt?: string;
};

/**
 * identity 有两种真实存法：制作台写入时是 JSON 字符串，编排/导入写入时是对象。
 * 只认字符串会让对象形态的 aliasNames 全部丢失（实测第 5 集「红衣女子」的 aliasNames=["蟒妻","蛇妻"]
 * 因此没被读到，资产库把她和蟒妻拆成两张卡、段参考也拿不到蟒妻的图）。
 */
export function parseCastExtra(value: unknown): CastExtra {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as CastExtra;
    if (typeof value !== "string" || !value.trim().startsWith("{")) return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as CastExtra : {};
    } catch { return {}; }
}

/**
 * 影策 definition.aliases 归一读取：
 * 共享节点 characterAliases > draft identity.aliasNames/aliases > registry.aliases/alias > asset.data.aliases。
 */
export function readCastAliases(identity: unknown, row: Record<string, any> | undefined, dataAliases: unknown): string[] {
    const extra = parseCastExtra(identity);
    const pick = (value: unknown): string[] => Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map(item => item.trim())
        : [];
    const fromExtra = pick(extra.aliasNames).length ? pick(extra.aliasNames) : pick(extra.aliases);
    const fromRow = pick(row?.aliases ?? row?.alias);
    const candidates = fromExtra.length ? fromExtra : fromRow.length ? fromRow : pick(dataAliases);
    return Array.from(new Set(candidates));
}
