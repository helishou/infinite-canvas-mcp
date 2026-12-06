/**
 * 角色身份守卫：任何入口（制作台「新增设定」、MCP/对话工具、导入）在新建角色档案前，
 * 先用归一名字键确认「这个人物是不是已经有了」。
 *
 * 背景（2026-11-30 实测《半路蛇妻》）：同一人物在 ep3 建「巨蟒」、ep5 建「巨兽」，共享画布上
 * 却是「蟒妻」，资产库因此出现三张卡。拆镜阶段已按共享画布归一（pipeline.reusedCharacterSeeds），
 * 但手工新增/导入不经过拆镜，仍会各建一份。这里把同一判定抽成纯函数，供 op 层复用。
 */

/** 归一比较键：小写、去空白与标点，并去掉「设定/定妆/v2」这类表单尾缀。 */
export function characterIdentityKey(value: unknown): string {
    return String(value ?? "")
        .toLowerCase()
        .replace(/[\s\p{P}\p{S}]/gu, "")
        .replace(/(设定|定妆|造型|立绘|v\d+|版本\d+|final|备份|旧版|新版)$/gu, "");
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const rows = (value: unknown): Array<Record<string, any>> =>
    Array.isArray(value) ? value.filter(item => item && typeof item === "object") as Array<Record<string, any>> : [];

/** 档案行声明的别名：`identity.aliasNames` / `identity.aliases` / `aliases` / `alias` 都认（对象或 JSON 字符串）。 */
export function characterRowAliases(row: Record<string, any> | undefined): string[] {
    if (!row) return [];
    const out: string[] = [];
    const push = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(item => { const name = text(item); if (name) out.push(name); });
        else if (typeof value === "string") out.push(...value.split(/[,，、;；|]/).map(item => item.trim()).filter(Boolean));
    };
    push(row.aliases); push(row.alias);
    if (row.identity) {
        let identity: any = row.identity;
        if (typeof identity === "string") { try { identity = JSON.parse(identity); } catch { identity = null; } }
        if (identity && typeof identity === "object") { push(identity.aliasNames); push(identity.aliases); }
    }
    return [...new Set(out)];
}

export type CharacterIdentityTarget =
    | { kind: "episode"; name: string; entityId: string; aliases: string[] }
    | { kind: "shared"; name: string; sourceNodeId: string; assetId: string; aliases: string[] }
    | { kind: "other-episode"; name: string; episodeLabel: string; aliases: string[] };

export type SharedCharacterRef = { name: string; aliases: string[]; sourceNodeId: string; assetId: string };

const keysOf = (name: string, aliases: string[]): Set<string> =>
    new Set([name, ...aliases].map(characterIdentityKey).filter(Boolean));

/**
 * 解析「要新建的这个角色」在权威数据里的归属：
 * - 本集已有同一身份 → `episode`（应直接复用，不再建档案）
 * - 共享画布已有同一身份 → `shared`（应建成 write-through 登记）
 * - 只有别的集有 → `other-episode`（提示去资产库合并或改用共享登记）
 * - 都没有 → `null`（可以真正新建）
 */
export function resolveCharacterIdentity(input: {
    name: string;
    episodeSource?: Record<string, any> | undefined;
    siblingSources?: Array<Record<string, any> | undefined>;
    sharedCharacters?: SharedCharacterRef[];
}): CharacterIdentityTarget | null {
    const wanted = characterIdentityKey(input.name);
    if (!wanted) return null;

    for (const row of rows(input.episodeSource?.character_registry)) {
        const name = text(row.name ?? row.characterName);
        const aliases = characterRowAliases(row);
        if (keysOf(name, aliases).has(wanted)) {
            return { kind: "episode", name: name || input.name, entityId: text(row.id) || name, aliases };
        }
    }

    for (const shared of input.sharedCharacters || []) {
        if (keysOf(shared.name, shared.aliases).has(wanted)) {
            return { kind: "shared", name: shared.name, sourceNodeId: shared.sourceNodeId, assetId: shared.assetId, aliases: shared.aliases };
        }
    }

    let index = 0;
    for (const source of input.siblingSources || []) {
        index += 1;
        for (const row of rows(source?.character_registry)) {
            const name = text(row.name ?? row.characterName);
            const aliases = characterRowAliases(row);
            if (keysOf(name, aliases).has(wanted)) {
                const episode = text(source?.episode?.title) || text(source?.episode?.episodeNo) || "";
                return { kind: "other-episode", name: name || input.name, episodeLabel: episode || `第 ${index} 集`, aliases };
            }
        }
    }

    return null;
}
