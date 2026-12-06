/**
 * 疑似重复角色检测：同一人物被按集建成多份档案时给出证据与建议主卡。
 * 只做「提示 + 可执行的合并目标」，不自动改数据；合并仍走制作稿的别名 op（可逆）。
 */
export type DuplicateCharacterMember = {
    episodeId: string;
    episodeNo: number;
    entityId: string;
    name: string;
    aliases: string[];
    /** 制作稿档案行的 identity 原对象：合并时保留其它键，只并别名。 */
    identity?: Record<string, unknown>;
};
export type SharedCharacterRow = { nodeId: string; name: string; aliases: string[] };
export type DuplicateCharacterGroup = {
    /** 建议主卡名（共享画布优先，其次图片/出现最早）。 */
    canonical: string;
    members: DuplicateCharacterMember[];
    evidence: string;
};

/** 名字归一：与 dedupe 同口径（去「角色：」前缀、空白与间隔符），再剥离版本/形态尾缀。 */
function identityKeys(name: string): string[] {
    const base = (name || "").toLocaleLowerCase("zh-CN").replace(/^角色[：:]\s*/, "").replace(/[\s·•・._-]+/g, "").trim();
    if (!base) return [];
    const formless = base
        .replace(/(?:设定|定妆|造型|立绘|剧照|概念)?图?v\d+(?:\.\d+)*$/, "")
        .replace(/(?:设定|定妆|造型|立绘|剧照|概念图|参考图)图?$/, "");
    const stripped = (formless || base).replace(/(?:蟒身|蛇身)$/, "");
    return Array.from(new Set([base, formless, stripped].filter(Boolean)));
}

/** 成员的全部称呼键：本名 + 规范名 + 别名。 */
function keysOf(member: { name: string; aliases: string[] }): Set<string> {
    const keys = new Set<string>();
    for (const name of [member.name, ...member.aliases]) for (const key of identityKeys(name)) keys.add(key);
    return keys;
}

/** 共享画布上是否已有这个人物：新增设定时命中就只登记引用，不再新建资产与档案。 */
export function findSharedCharacterByName(shared: ReadonlyArray<SharedCharacterRow>, name: string, aliases: string[] = []): SharedCharacterRow | undefined {
    const wanted = new Set(identityKeys(name));
    for (const alias of aliases) for (const key of identityKeys(alias)) wanted.add(key);
    if (!wanted.size) return undefined;
    return shared.find(row => [...keysOf({ name: row.name, aliases: row.aliases })].some(key => wanted.has(key)));
}

/**
 * 找出「名字/别名有交集，但档案还没互相声明别名」的角色组。
 * shared 里的共享画布角色参与匹配，用来把分集档案并到已有主卡。
 */
export function findCharacterDuplicates(
    episodes: ReadonlyArray<{ episodeId: string; episodeNo: number; characters: DuplicateCharacterMember[] }>,
    shared: ReadonlyArray<SharedCharacterRow> = [],
): DuplicateCharacterGroup[] {
    const members: DuplicateCharacterMember[] = [];
    for (const episode of episodes) for (const character of episode.characters) members.push(character);
    if (!members.length) return [];
    const parent = new Map<string, string>();
    const find = (id: string): string => {
        const root = parent.get(id);
        if (!root || root === id) return id;
        const resolved = find(root);
        parent.set(id, resolved);
        return resolved;
    };
    const union = (left: string, right: string) => {
        const a = find(left), b = find(right);
        if (a !== b) parent.set(a, b);
    };
    const keyOwner = new Map<string, string>();
    for (const member of members) {
        const id = member.entityId;
        if (!parent.has(id)) parent.set(id, id);
        for (const key of keysOf(member)) {
            const owner = keyOwner.get(key);
            if (owner) union(owner, id);
            else keyOwner.set(key, id);
        }
    }
    // 共享画布角色也占一个节点：命中同一键的分集档案归到它名下，并记下该组的主卡名。
    const sharedKeys = new Map<string, string>();
    const sharedNameByRoot = new Map<string, string>();
    for (const row of shared) {
        const id = `shared:${row.nodeId}`;
        if (!parent.has(id)) parent.set(id, id);
        for (const key of keysOf({ name: row.name, aliases: row.aliases })) {
            sharedKeys.set(key, id);
            const owner = keyOwner.get(key);
            if (owner) union(owner, id);
        }
    }
    for (const row of shared) {
        const root = find(`shared:${row.nodeId}`);
        if (!sharedNameByRoot.has(root)) sharedNameByRoot.set(root, row.name);
    }
    const grouped = new Map<string, DuplicateCharacterMember[]>();
    for (const member of members) {
        const root = find(member.entityId);
        grouped.set(root, [...(grouped.get(root) || []), member]);
    }
    const result: DuplicateCharacterGroup[] = [];
    for (const [root, group] of grouped) {
        const distinct = new Set(group.map(member => member.entityId));
        if (distinct.size < 2) continue;
        const sharedRowName = sharedNameByRoot.get(root);
        const canonical = sharedRowName || group.slice().sort((a, b) => a.episodeNo - b.episodeNo)[0].name;
        const canonicalKeys = new Set(identityKeys(canonical));
        // 已经声明过别名的组不算重复：成员别名里已经写了主卡名，说明用户意图已经表达。
        // 注意只认「别名」而不认同名——同名不同档案（含 设定/定妆 v2 尾缀）仍应提示合并。
        const merged = group.every(member => member.name === canonical
            || member.aliases.some(alias => canonicalKeys.has(identityKeys(alias)[0] || "")));
        if (merged) continue;
        result.push({
            canonical,
            members: group.sort((a, b) => a.episodeNo - b.episodeNo),
            evidence: group.map(member => `第${member.episodeNo}集「${member.name}」${member.aliases.length ? `（别名 ${member.aliases.join("/")}）` : ""}`).join(" + "),
        });
    }
    return result.sort((a, b) => b.members.length - a.members.length);
}
