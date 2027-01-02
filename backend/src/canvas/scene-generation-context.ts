export type SceneNode = Record<string, unknown>;

/** 纯提取场景色卡文本，供撰写期作为素材交给写作模型；H3 生成链路不再追加到正文。 */
export function scenePaletteBlocks(scenes: SceneNode[]) {
    const seen = new Set<string>();
    return scenes.flatMap((node) => {
        const id = String(node.id || "");
        if (id && seen.has(id)) return [];
        if (id) seen.add(id);
        const metadata = recordOf(node.metadata);
        const notes = String(metadata.sceneColorCardPrompt || "").trim();
        const colors = Array.isArray(metadata.sceneColorPalette)
            ? [...new Set(metadata.sceneColorPalette.map(normalizeHex).filter((value): value is string => Boolean(value)))]
            : [];
        if (!notes && !colors.length) return [];
        const name = String(metadata.sceneName || node.title || "未命名场景").trim();
        const notedColors = new Set([...(notes.matchAll(/#[\da-f]{6}\b/gi))].map(([hex]) => hex.toUpperCase()));
        const missingColors = colors.filter((hex) => !notedColors.has(hex));
        return [`【场景色彩：${name}】${notes ? `\n${notes}` : ""}${missingColors.length ? `\nHEX 色号：${missingColors.join("、")}` : ""}`];
    });
}

function normalizeHex(value: unknown) {
    const text = String(value || "").trim();
    return /^#[\da-f]{6}$/i.test(text) ? text.toUpperCase() : undefined;
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Scope palette context by exact formal asset/node identifiers. Names are
 * labels only. If there is no identity proof on old data, retain the prior
 * contextual behaviour rather than guessing which palette applies. */
export function scenePaletteBlocksForReferences(scenes: SceneNode[], referenceBindings: Record<string, unknown>[], assetNodes: Record<string, unknown>) {
    const sceneRefs = referenceBindings.filter(row => row.role === "scene");
    const identities = new Set(sceneRefs.flatMap(row => {
        const assetId = String(row.assetId || "");
        const registered = recordOf(assetNodes[assetId]);
        return [assetId, String(row.sourceNodeId || ""), String(registered.nodeId || "")].filter(Boolean);
    }));
    if (!identities.size) return scenePaletteBlocks(scenes).slice(0, 6);
    const matching = scenes.filter(node => {
        const metadata = recordOf(node.metadata);
        return [node.id, metadata.sceneAssetId, metadata.productionAssetId, metadata.sharedLibraryAssetId]
            .some(value => value != null && identities.has(String(value)));
    });
    // A mismatching, proven formal reference must never receive another
    // scene's palette. Old scenes without identity evidence retain context.
    return scenePaletteBlocks(matching).slice(0, 6);
}
