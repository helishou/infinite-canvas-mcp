/** Presentation only: a queue label must never change the target/receipt used by stop and retry. */
type FormalSegment = { id?: unknown; title?: unknown };
type Clip = { id: string; nodeId?: string; targetId?: string; canvasTaskId?: string; title?: string };
type EpisodeSnapshot = { draft?: unknown };
type JobTitle = {
    title: string;
    episodeId?: string;
    segmentId?: string;
    kind?: string;
    stage?: string;
    /** A separately proven source id for log/physical-Clip rows; never used for action routing. */
    titleTargetId?: string;
    segmentTitle?: string;
    isSegment?: boolean;
};

export function resolveQueueClip<T extends Clip>(clips: readonly T[], receipt: { taskId: string; nodeId?: string; segmentId?: string }): T | undefined {
    const candidates = clips.filter(clip => clip.id === receipt.segmentId && (!receipt.nodeId || clip.nodeId === receipt.nodeId));
    const exact = candidates.filter(clip => clip.canvasTaskId === receipt.taskId);
    if (exact.length === 1) return exact[0];
    // Match older attempts only with an exact node+Clip location. Never guess
    // a node-less legacy receipt from the remaining projected candidates.
    return receipt.nodeId && candidates.length === 1 ? candidates[0] : undefined;
}

const positive = (value: unknown) => Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
// Only parse the explicitly generated historical job-label contract, never a
// free-text shot title (which may happen to contain a shot/segment number).
const recorded = /^第\s*(\d+)\s*集\s*·\s*(?:第\s*(\d+)\s*段|段\s*(\d+))\s*·\s*(视频提示词|提示词|视频)(.*)$/;

export function studioQueueTitle(job: JobTitle, episodeNo: number | undefined, production: EpisodeSnapshot | undefined): string {
    const target = job.titleTargetId ?? job.segmentId;
    const segment = job.isSegment || Boolean(target);
    if (!segment) return job.title;
    const history = job.title.match(recorded);
    const no = positive(episodeNo) ?? positive(history?.[1]);
    const prefix = `第${no ?? "?"}集`;
    const step = String(job.stage || job.kind || "").toLowerCase();
    const operation = /prompt|提示词/.test(step) ? "提示词" : "视频";
    const draft = production?.draft as { director?: { source?: { segments?: unknown } } } | undefined;
    const source = draft?.director?.source?.segments;
    const ordered = Array.isArray(source) ? source as FormalSegment[] : undefined;
    const matches = target && ordered ? ordered.map((item, index) => ({ item, index })).filter(entry => entry.item?.id === target) : [];
    if (matches.length !== 1) {
        // A removed/reordered segment never masquerades as the current segment
        // with its previous ordinal. Preserve a recorded number as historical.
        const old = positive(history?.[2] || history?.[3]);
        const label = old ? (ordered ? `原第${old}段` : `第${old}段`) : "段号未知";
        const detail = job.segmentTitle?.trim() || (history ? history[4] + history[5] : job.title.includes("已重拆") ? operation + "（已重拆）" : operation);
        return `${prefix} · ${label} · ${detail}`;
    }
    const { item, index } = matches[0];
    const generic = /^(?:第\s*\d+\s*段|段\s*\d+|剧情段|段视频|段提示词|视频|提示词)$/;
    const formalTitle = typeof item.title === "string" ? item.title.trim() : "";
    const clipTitle = job.segmentTitle?.trim() || "";
    const title = [formalTitle, clipTitle].find(text => text && !generic.test(text));
    const detail = title ? `${title} · ${operation}` : operation;
    return `${prefix} · 第${index + 1}段 · ${detail}`;
}
