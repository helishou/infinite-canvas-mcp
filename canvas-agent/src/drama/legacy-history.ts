/**
 * 改编前 H3 Clip 的只读历史投影。
 *
 * 重新改编会重建 Segment / Shot id：H3 节点里留下的旧 Clip 仍有 generation_logs 和 results[]，
 * 但它的 productionClipProjection.targetId 已不在当前制作稿里。旧 Clip 与当前段之间没有可靠身份
 * （targetId、镜头 id、标题都会变），所以这里只做只读展示，不把旧版本归属到任何当前段，
 * 也不提供「设为当前」——那是需要逐段核对并写回数据的操作。
 */
export type StudioLegacyClipVersion = {
    id: string;
    version: number | null;
    startedAt: string;
    model: string;
    status: string;
    storageKey: string;
    url: string;
    source: "pipeline" | "upload" | "canvas" | "restore";
    canvasKept?: boolean;
};

export type StudioLegacyClipHistory = {
    clipId: string;
    nodeId: string;
    title: string;
    targetId: string;
    versions: StudioLegacyClipVersion[];
};

export type LegacyH3Segment = { nodeId: string; segment: Record<string, unknown>; archived?: boolean };

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function str(value: unknown): string {
    return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function videoStorageKey(output: unknown): string {
    const value = asRecord(output);
    const type = String(value.mimeType || value.type || "").toLowerCase();
    const key = str(value.storageKey);
    if (key.startsWith("video:") || type.startsWith("video")) return key;
    return "";
}

function versionOf(log: Record<string, unknown>, no: number | null): StudioLegacyClipVersion {
    const outputs = Array.isArray(log.outputs) ? log.outputs.map(videoStorageKey).filter(Boolean) : [];
    return {
        id: str(log.id), version: no, startedAt: str(log.startedAt), model: str(log.model), status: str(log.status),
        storageKey: outputs[0] || "", url: "", source: "pipeline",
    };
}

/** Vn 只给「成功且有视频产物」的日志按时间升序编号；失败/取消保持无编号。 */
function numberedLogs(logs: readonly Record<string, unknown>[]): StudioLegacyClipVersion[] {
    let successNo = 0;
    return logs.slice()
        .sort((a, b) => str(a.startedAt).localeCompare(str(b.startedAt)))
        .map((log) => {
            const status = str(log.status).toLowerCase();
            const hasVideo = (Array.isArray(log.outputs) ? log.outputs : []).some((output) => Boolean(videoStorageKey(output)));
            const no = (status === "success" || status === "succeeded") && hasVideo ? ++successNo : null;
            return versionOf(log, no);
        })
        .reverse();
}

/**
 * @param currentSegmentIds 当前制作稿的段 id；为空时返回空，避免草稿尚未加载时把当前 Clip 误判为遗留。
 */
export function deriveLegacyClipHistory(
    h3Segments: readonly LegacyH3Segment[],
    currentSegmentIds: ReadonlySet<string>,
    logs: readonly Record<string, unknown>[],
    mediaUrl: (storageKey: string) => string = () => "",
): StudioLegacyClipHistory[] {
    if (!currentSegmentIds.size) return [];
    const locationsByClip = new Map<string, Set<string>>();
    for (const { nodeId, segment } of h3Segments) {
        const key = str(segment.id);
        const locations = locationsByClip.get(key) ?? new Set<string>();
        locations.add(nodeId);
        locationsByClip.set(key, locations);
    }
    const logsByClip = new Map<string, Record<string, unknown>[]>();
    for (const log of logs) {
        const id = str(log.segmentId);
        if (!id) continue;
        const list = logsByClip.get(id) || [];
        list.push(log);
        logsByClip.set(id, list);
    }
    const result: StudioLegacyClipHistory[] = [];
    for (const { nodeId, segment, archived } of h3Segments) {
        const targetId = str(asRecord(segment.productionClipProjection).targetId);
        if (!archived && currentSegmentIds.has(targetId)) continue;
        const clipId = str(segment.id);
        if (!clipId) continue;
        const versions = numberedLogs((logsByClip.get(clipId) || []).filter(log =>
            str(log.nodeId) ? str(log.nodeId) === nodeId : locationsByClip.get(clipId)?.size === 1));
        const known = new Set(versions.map((version) => version.storageKey).filter(Boolean));
        const results = Array.isArray(segment.results) ? segment.results : [];
        for (const raw of results) {
            const key = str(asRecord(raw).storageKey);
            if (!key || known.has(key)) continue;
            versions.push({ id: `canvas:${key}`, version: null, startedAt: "", model: "", status: "success", storageKey: key, url: "", source: "canvas", canvasKept: true });
        }
        if (!versions.length) continue;
        for (const version of versions) version.url = version.storageKey ? mediaUrl(version.storageKey) : "";
        result.push({ clipId, nodeId, title: str(segment.title) || clipId, targetId, versions });
    }
    return result;
}
