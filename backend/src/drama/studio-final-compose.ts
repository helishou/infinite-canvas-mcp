import { statSync } from "node:fs";
import { z } from "zod";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { segmentExecutionTargets } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { commandFingerprint } from "../canvas/collaboration.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { createStores } from "../stores/index.js";
import { recordTake } from "./clip-video-versions.js";
import type { EpisodeProductionService } from "./production.js";

const id = z.string().min(1);
export const studioFinalComposeSchema = z.object({
    operationId: id, canvasId: id, storageKey: id, taskId: id.optional(),
    previousFinal: z.object({ storageKey: z.string(), at: z.string(), episodeStorageKey: z.string() }),
    clips: z.array(z.object({
        targetId: id, nodeId: id, segmentId: id, storageKey: id,
        duration: z.number().finite().nonnegative(), generationLogId: z.string(),
    })).min(1),
});

function changed(): never {
    throw Object.assign(new Error("合成期间分段、所选视频或成片已变更，已保留当前版本。请按当前分段重新合成。"), { code: "FINAL_COMPOSE_CHANGED" });
}

/** Revalidate the clicked inputs in the same SQLite transaction as both final pointers.
 * The generic concat task is archived even when a later change prevents adoption. */
export async function commitStudioFinal(service: EpisodeProductionService, episodeId: string, input: z.infer<typeof studioFinalComposeSchema>) {
    const db = service.storageDatabase();
    const operationId = "studio-final:" + input.operationId;
    const intent = commandFingerprint(input);
    if (service.operationReceipt(episodeId, operationId, intent)) return { storageKey: input.storageKey };
    const current = service.get(episodeId);
    const prior = current.draft.director?.workflow.finalResource as { storageKey?: string; key?: string; at?: string } | undefined;
    if ((prior?.storageKey || "") !== input.previousFinal.storageKey || (prior?.at || "") !== input.previousFinal.at) changed();
    const finalResource = { storageKey: input.storageKey, at: new Date().toISOString(), stale: false, ...(input.taskId ? { taskId: input.taskId } : {}) };
    await service.edit(episodeId, {
        operationId, orchestrationIntentHash: intent, expectedRevision: current.revision,
        ops: [{ type: "set_director_workflow", patch: { finalResource } }],
    }, undefined, false, next => {
        // The episode list reads the column with a legacy workflow fallback. The workflow
        // candidate is already persisted in this transaction, so use the previous draft for that fallback.
        const row = db.db.prepare("SELECT canvas_id, final_resource FROM drama_episodes WHERE id=?").get(episodeId);
        if (row?.canvas_id !== input.canvasId
            || (row.final_resource || prior?.storageKey || prior?.key || "") !== input.previousFinal.episodeStorageKey) changed();
        const project = db.getCanvasProject(input.canvasId);
        const segments = next.draft.director?.source.segments;
        if (!project || !Array.isArray(segments) || segments.length !== input.clips.length) changed();
        const targets = segmentExecutionTargets(project.nodes, { kind: "episode", id: episodeId });
        const groups = new Map(next.draft.clipGroups.map(group => [group.id, group]));
        for (const [i, expected] of input.clips.entries()) {
            const live = targets.get(expected.targetId), group = groups.get(expected.targetId);
            if (segments[i]?.id !== expected.targetId || !live || live.nodeId !== expected.nodeId || live.segmentId !== expected.segmentId
                || (group?.nodeId && group.segmentId && (group.nodeId !== live.nodeId || group.segmentId !== live.segmentId))
                || live.clip.resultStorageKey !== expected.storageKey || (Number(live.clip.duration) || 0) !== expected.duration
                || (selectedH3Take(live.clip)?.generationLogId || live.clip.generationLogId || "") !== expected.generationLogId) changed();
        }
        const currentOutputs = new Set(new H3RunPlanner(createStores(db)).selectedOutputStates(project)
            .filter(row => row.state === "current").map(row => JSON.stringify([row.nodeId, row.segmentId])));
        if (input.clips.some(row => !currentOutputs.has(JSON.stringify([row.nodeId, row.segmentId])))) changed();
        if (input.clips.length === 1) {
            if (input.taskId || input.storageKey !== input.clips[0].storageKey) changed();
        } else {
            const task = input.taskId && db.getTask(input.taskId);
            if (!task || task.kind !== "video-concat" || task.status !== "succeeded" || task.params.layout !== "sequence"
                || (task.result?.media as { storageKey?: string } | undefined)?.storageKey !== input.storageKey) changed();
            const { videos, durations } = task.input;
            if (!Array.isArray(videos) || !Array.isArray(durations) || videos.length !== input.clips.length
                || durations.length !== input.clips.length || input.clips.some((row, i) => videos[i] !== row.storageKey || durations[i] !== row.duration)) changed();
        }
        const media = db.getMediaFile(input.storageKey);
        const file = media && statSync(media.filePath, { throwIfNoEntry: false });
        if (!file?.isFile() || !media?.mimeType.startsWith("video/") || file.size <= 0 || file.size !== media.bytes) throw new Error("成片未完整归档，已保留当前版本");
        db.setEpisodeFinalResource(episodeId, { storageKey: input.storageKey, stale: false });
        recordTake(db, { episodeId, ownerId: "final:" + episodeId, kind: "final", storageKey: input.storageKey, taskId: input.taskId });
    });
    return { storageKey: input.storageKey };
}
