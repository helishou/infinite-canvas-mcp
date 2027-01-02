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
    // Asset IDs are not slot IDs: one asset can have distinct uses, owners,
    // selections and source locations. Indexing just the first row by asset
    // caused every later refresh to append the same alternate slot again.
    const merged = [...kept];
    const idOf = (row: Record<string, any>) => String(row.id || row.bindingId || "").trim();
    const roleOf = (row: Record<string, any>) => ["identity", "character"].includes(row.role) ? "character_identity"
        : row.role === "environment" ? "scene" : String(row.role || "");
    const selectionOf = (row: Record<string, any>) => {
        const selection = row.resultSelectionPolicy;
        return selection?.mode === "selected_result" ? JSON.stringify([selection.mode, selection.resultId]) : "";
    };
    const compatible = (candidate: Record<string, any>, known: Record<string, any>) => {
        const identity = pictureIdentity(candidate), knownIdentity = pictureIdentity(known);
        if (identity && knownIdentity && identity !== knownIdentity) return false;
        // A known owner must never be silently transferred to a different Subject.
        if (candidate.subjectId && known.subjectId && candidate.subjectId !== known.subjectId) return false;
        if (candidate.pictureBindingId && known.pictureBindingId && candidate.pictureBindingId !== known.pictureBindingId) return false;
        for (const field of ["sourceProjectId", "sourceNodeId", "mediaType", "retentionLevel", "groupId", "outfitId"]) {
            if (candidate[field] && known[field] && candidate[field] !== known[field]) return false;
        }
        if (String(candidate.usage || "reference") !== String(known.usage || "reference")) return false;
        if (String(candidate.mediaBinding || "") !== String(known.mediaBinding || "")) return false;
        if (selectionOf(candidate) !== selectionOf(known)) return false;
        if (roleOf(candidate) && roleOf(known) && roleOf(candidate) !== roleOf(known)) return false;
        // Explicit picture purposes remain separate; a missing legacy purpose can
        // be enriched only with the exact asset or node + media witness below.
        const purposes = (row: Record<string, any>) => Array.isArray(row.picturePurpose) ? [...new Set(row.picturePurpose)].sort().join("|") : "";
        if (purposes(candidate) && purposes(known) && purposes(candidate) !== purposes(known)) return false;
        // Legacy projected rows can lack Subject/source-node fields altogether.
        // The exact same formal asset + archived image is a witness for an
        // otherwise compatible ordinary slot, not just a same-name/media guess.
        if (identity !== knownIdentity && (!identity || !knownIdentity)) {
            const exactMedia = Boolean(candidate.storageKey && candidate.storageKey === known.storageKey);
            const exactAsset = Boolean(candidate.assetId && candidate.assetId === known.assetId);
            const exactNode = Boolean(candidate.sourceNodeId && candidate.sourceNodeId === known.sourceNodeId);
            if (!exactMedia || !(exactAsset || exactNode)) return false;
        }
        return true;
    };
    for (const candidate of rows(incoming)) {
        const key = bindingKey(candidate), id = idOf(candidate), identity = pictureIdentity(candidate);
        if (!key) continue;
        // An existing exact slot belongs to the canvas, including its disabled
        // state. Never add a second row with the same ID or overwrite a conflict.
        const exact = id ? merged.find(row => idOf(row) === id) : undefined;
        if (exact && !compatible(candidate, exact)) continue;
        const selection = merged.filter(row => compatible(candidate, row));
        const formal = identity ? selection.filter(row => pictureIdentity(row) === identity) : [];
        const direct = selection.filter(row => bindingKey(row) === key);
        const media = String(candidate.storageKey || "");
        const aliases = selection.filter(row => {
            const knownKey = bindingKey(row);
            const prefix = knownKey && (knownKey.startsWith(`${key}-`) || key.startsWith(`${knownKey}-`));
            const sameSource = candidate.sourceNodeId && candidate.sourceProjectId
                && candidate.sourceNodeId === row.sourceNodeId && candidate.sourceProjectId === row.sourceProjectId;
            return media && media === String(row.storageKey || "") && (prefix || sameSource);
        });
        const current = exact || (formal.length === 1 ? formal[0] : undefined)
            || (direct.length === 1 ? direct[0] : undefined)
            || (aliases.length === 1 ? aliases[0] : undefined);
        if (!current) {
            // An old asset-only row cannot disambiguate several existing uses.
            // Do not invent a new anonymous slot at each automatic refresh.
            if (!identity && (direct.length > 1 || aliases.length > 1) && (!id || [...direct, ...aliases].some(row => pictureIdentity(row)))) continue;
            merged.push({ ...candidate });
            continue;
        }
        if (key !== bindingKey(current)) current.assetId = key;
        if (identity && !pictureIdentity(current)) {
            current.subjectId = candidate.subjectId;
            current.pictureBindingId = candidate.pictureBindingId;
            if (!current.sourceNodeId && candidate.sourceNodeId) current.sourceNodeId = candidate.sourceNodeId;
        }
        // Exact formal identity can fill a missing purpose without changing
        // any explicitly authored purpose, image, or slot order.
        if (identity && pictureIdentity(current) === identity && Array.isArray(candidate.picturePurpose) && candidate.picturePurpose.length
            && !(Array.isArray(current.picturePurpose) && current.picturePurpose.length)) current.picturePurpose = candidate.picturePurpose;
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
        .map(binding => `${bindingKey(binding)}|${String(binding.storageKey || "")}|${String(binding.role || "")}|${pictureIdentity(binding)}|${JSON.stringify([...(Array.isArray(binding.picturePurpose) ? binding.picturePurpose : [])].sort())}`)
        .join("\n");
    return signature(before) !== signature(after);
}

/** 供制作台侧检验使用的资产键集合。 */
export function referenceBindingKeys(bindings: unknown): string[] {
    return rows(bindings).map(bindingKey).filter(Boolean);
}
