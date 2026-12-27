/**
 * 画布权威下的参考图自动绑定。
 *
 * 契约：`metadata.segments[].referenceBindings` 是唯一权威，用户手选/手删都算数。
 * 本模块只做「补缺」与「刷新媒体快照」，绝不覆盖已有选择、绝不重排已有顺序：
 * - 画布已有该资产 → 保留原有行（空的 storageKey/url/mimeType 用派生值补上）；
 * - 画布没有该资产 → 追加到末尾（这正是「新加/换资产自动进片」）；
 * - 派生为空（老剧目无结构化引用）→ 原样返回画布绑定，不做任何推测。
 */
const rows = (value: unknown): Array<Record<string, any>> => Array.isArray(value) ? value as Array<Record<string, any>> : [];

const pictureIdentity = (binding: Record<string, any>): string => {
    const subjectId = String(binding.subjectId || "").trim(), pictureBindingId = String(binding.pictureBindingId || "").trim();
    return subjectId && pictureBindingId ? JSON.stringify([subjectId, pictureBindingId]) : "";
};

const bindingKey = (binding: Record<string, any>) => String(binding.assetId || binding.id || "").trim();

/** `<Picture N>` 里的编号；不是该形式返回 0。 */
const pictureNumber = (label: unknown) => {
    const matched = /^<Picture (\d+)>/.exec(String(label || ""));
    return matched ? Number(matched[1]) : 0;
};

/**
 * 合并：`existing`（画布当前）在前且顺序不变，`incoming`（按源稿派生）只补缺。
 * 同一资产已有行时，仅回填空的媒体快照字段，避免共享资产换图后画布锁死旧图。
 */
export function mergeAutoReferenceBindings(existing: unknown, incoming: unknown): Array<Record<string, any>> {
    const kept = rows(existing).map(binding => ({ ...binding }));
    const byKey = new Map<string, Record<string, any>>();
    for (const binding of kept) {
        const key = bindingKey(binding);
        if (key && !byKey.has(key)) byKey.set(key, binding);
    }
    const merged = [...kept];
    const byPicture = new Map(kept.flatMap(binding => {
        const identity = pictureIdentity(binding);
        return identity ? [[identity, binding] as const] : [];
    }));
    /**
     * 画布上常见「资产本体 id + 后缀哈希」的历史派生 id（`asset-x-7f3a...`）。
     * 它和资产计划里的 `asset-x` 是同一张图，必须认成同一行：
     * 否则每次补绑都会追加一行幽灵绑定，审计同时报「缺失」和「多余」。
     * 判定顺序：精确 id → 前缀等价（两边互为 `<id>-<suffix>`）→ storageKey 相同。
     */
    const matchOf = (key: string, candidate: Record<string, any>): Record<string, any> | undefined => {
        const identity = pictureIdentity(candidate);
        if (identity && byPicture.has(identity)) return byPicture.get(identity);
        const isCompatible = (known: Record<string, any>) => {
            const knownIdentity = pictureIdentity(known);
            if (identity && knownIdentity) return identity === knownIdentity;
            // A formal choice can reuse a legacy row only when the actual image
            // and source node agree, never just because it has the same asset ID.
            if (identity) return Boolean(candidate.storageKey && candidate.sourceNodeId
                && candidate.storageKey === known.storageKey && candidate.sourceNodeId === known.sourceNodeId);
            if (knownIdentity) return false;
            if (candidate.role && known.role && candidate.role !== known.role) return false;
            if (candidate.sourceNodeId && known.sourceNodeId && candidate.sourceNodeId !== known.sourceNodeId) return false;
            if (candidate.sourceProjectId && known.sourceProjectId && candidate.sourceProjectId !== known.sourceProjectId) return false;
            return true;
        };
        const direct = byKey.get(key);
        if (direct && isCompatible(direct)) return direct;
        const storageKey = String(candidate.storageKey || "");
        for (const [knownKey, known] of byKey) {
            const prefixRelated = knownKey.startsWith(`${key}-`) || key.startsWith(`${knownKey}-`);
            const sameMedia = Boolean(storageKey) && storageKey === String(known.storageKey || "");
            // Same bytes do not establish identity. Legacy suffix aliases require
            // matching actual media; explicit cross-identity sources remain separate.
            const sameSource = Boolean(candidate.sourceNodeId && candidate.sourceProjectId
                && candidate.sourceNodeId === known.sourceNodeId && candidate.sourceProjectId === known.sourceProjectId);
            if (sameMedia && (prefixRelated || sameSource) && isCompatible(known)) return known;
        }
        return undefined;
    };
    for (const candidate of rows(incoming)) {
        const key = bindingKey(candidate);
        if (!key) continue;
        const current = matchOf(key, candidate);
        if (!current) {
            const added = { ...candidate };
            if (!byKey.has(key)) byKey.set(key, added);
            const identity = pictureIdentity(added);
            if (identity) byPicture.set(identity, added);
            merged.push(added);
            continue;
        }
        // 命中历史派生 id：把行内的资产键归一到资产计划 id（画布不再累积幽灵资产）。
        if (key !== bindingKey(current)) current.assetId = key;
        const identity = pictureIdentity(candidate);
        if (identity && !pictureIdentity(current)) {
            current.subjectId = candidate.subjectId;
            current.pictureBindingId = candidate.pictureBindingId;
            if (candidate.picturePurpose) current.picturePurpose = candidate.picturePurpose;
            byPicture.set(identity, current);
        }
        for (const field of ["storageKey", "url", "mimeType", "label"]) {
            if (!String(current[field] || "").trim() && String(candidate[field] || "").trim()) current[field] = candidate[field];
        }
        if (current.enabled === undefined && candidate.enabled !== undefined) current.enabled = candidate.enabled;
    }
    /**
     * `<Picture N>` 是提示词里的引用编号，同一段内必须唯一。
     * 保留第一次出现的行（已生效的指向不动），后面的重复项顺延到当前最大编号之后。
     * 实测 ep2 有 6 段、ep1/ep3 各 1 段出现过两个 `<Picture 3>`（道具与角色同号），模型会指错图。
     */
    const seenLabels = new Set<string>();
    let nextPicture = merged.reduce((max, binding) => Math.max(max, pictureNumber(binding.label)), 0) + 1;
    return merged.map((binding, order) => {
        const label = String(binding.label || "");
        if (label && seenLabels.has(label)) {
            const relabeled = `<Picture ${nextPicture}>`;
            nextPicture += 1;
            seenLabels.add(relabeled);
            return { ...binding, label: relabeled, order };
        }
        if (label) seenLabels.add(label);
        return { ...binding, order };
    });
}

/** 合并结果是否真的改变了画布绑定（用于避免无意义写入与 revision 抖动）。 */
export function referenceBindingsChanged(before: unknown, after: unknown): boolean {
    const signature = (value: unknown) => rows(value)
        .filter(binding => binding.enabled !== false)
        .map(binding => `${bindingKey(binding)}|${String(binding.storageKey || "")}|${String(binding.role || "")}|${pictureIdentity(binding)}`)
        .join("\n");
    return signature(before) !== signature(after);
}

/** 供制作台侧检验使用的资产键集合。 */
export function referenceBindingKeys(bindings: unknown): string[] {
    return rows(bindings).map(bindingKey).filter(Boolean);
}
