import { archiveClipShots } from "../drama/history-clip-inputs.js";
import { productionNumbering } from "@basketikun/canvas-agent/drama/production-contract";
import type { BackendDatabase, CanvasProject } from "../db.js";
import { derivedStoryboardTracks, productionDraftForCanvas } from "../drama/storyboard-track.js";
import { syncGeneratedProductionAssetImage } from "../drama/pipeline-asset-image.js";
import { createHash } from 'node:crypto';
import { h3PromptContent, h3ExpectedDialogues } from '@basketikun/canvas-agent/plugins/minimax-h3/runtime-params';
import type { CanvasProjectFilter, CanvasProjectStore, H3NodeMaterial, H3ProductionRequirements } from "./types.js";

/** 画布项目 store。 */
export function createProjectStore(db: BackendDatabase): CanvasProjectStore {
    // A published snapshot carries its own clipGroups. The draft row stores only the authored
    // source, so draft targets come from the Clips that applied an artifact on the live canvas.
    const draftGroups = (snapshot: any, project: CanvasProject | null) => {
        const groups = new Map<string, { id: string; nodeId: string; segmentId: string; shotIds: string[] }>();
        for (const node of (project?.nodes || []) as any[]) {
            for (const clip of node?.metadata?.segments || []) {
                const targetId = clip?.productionClipProjection?.targetId;
                if (!targetId || groups.has(targetId)) continue;
                const source = (snapshot.director?.source?.segments || []).find((segment: any) => segment.id === targetId);
                groups.set(targetId, { id: targetId, nodeId: node.id, segmentId: clip.id, shotIds: Array.isArray(source?.shot_ids) ? source.shot_ids : [] });
            }
        }
        return [...groups.values()];
    };
    const requirementsFrom = (projectId: string, column: "published_json" | "draft_json", project?: CanvasProject): H3ProductionRequirements | null => {
        const row = db.db.prepare(`SELECT p.episode_id AS ownerId, p.revision, p.published_version AS version, p.${column} AS snapshot
            FROM episode_productions p JOIN drama_episodes e ON e.id=p.episode_id WHERE e.canvas_id=?
            UNION ALL SELECT project_id AS ownerId, revision, published_version AS version, ${column} AS snapshot
            FROM canvas_productions WHERE project_id=?`).get(projectId, projectId) as { ownerId: string; revision: number; version: number; snapshot: string | null } | undefined;
        if (!row?.snapshot) return null;
        const snapshot = JSON.parse(row.snapshot);
        const numbering = productionNumbering(snapshot.director?.source || {});
        const declaredGroups = Array.isArray(snapshot.clipGroups) ? snapshot.clipGroups : [];
        const groups = declaredGroups.length ? declaredGroups
            : draftGroups(snapshot, project?.id === projectId ? project : db.getCanvasProject(projectId));
        const sourceSegments = Array.isArray(snapshot.director?.source?.segments) ? snapshot.director.source.segments : [];
        const declaredEdges = new Map<string, { tailFrame?: boolean; videoContinuation?: boolean }>();
        for (const edge of Array.isArray(snapshot.director?.boundaries) ? snapshot.director.boundaries : []) {
            if (edge?.from && edge?.to) declaredEdges.set(JSON.stringify([edge.from, edge.to]), edge);
        }
        const boundaries = sourceSegments.slice(1).flatMap((segment: any, i: number) => {
            const from = sourceSegments[i]?.id, to = segment?.id;
            if (typeof from !== "string" || typeof to !== "string" || from === to) return [];
            const edge = declaredEdges.get(JSON.stringify([from, to]));
            return [{ from, to, tailFrame: edge?.tailFrame === true, videoContinuation: edge?.videoContinuation === true }];
        });
        return { boundaries, ownerId: row.ownerId, revision: row.revision, version: row.version, videoAspectRatio: snapshot.settings?.videoAspectRatio,
            clips: groups.filter((group: any) => group.nodeId && group.segmentId).map((group: any) => ({ nodeId: group.nodeId, segmentId: group.segmentId, targetId: String(group.id || ""),
                numbering: numbering.clips.find(clip => clip.segmentId === group.id),
                storyboardRequired: group.shotIds.length > 0 && group.shotIds.every((id: string) => {
                    const input = snapshot.director?.shotInputs?.[id];
                    return input?.keyframeAssetId && input.keyframePolicy !== "none";
                }),
                sourceHash: snapshot.director?.sourceHash,
                shotSnapshot: column === "draft_json" && snapshot.director?.source
                    ? archiveClipShots(snapshot.director.source, { id: group.id, shotIds: group.shotIds }) : undefined,
                literalDialogues: h3ExpectedDialogues(snapshot.director?.source || {}, group.shotIds),
                promptContentHash: (() => { const artifact = snapshot.director?.artifacts?.find((item: any) => item.kind === 'h3' && item.targetId === group.id); return artifact ? createHash('sha256').update(h3PromptContent(artifact.prompt)).digest('hex') : undefined; })(),
                shots: group.shotIds.map((id: string) => (snapshot.shots || []).find((shot: any) => shot.id === id)).filter(Boolean).map((shot: any) => ({ id: shot.id, duration: shot.duration })) })) };
    };
    return {
        // v7: 画布表无 folder_id 列；list 直接返全集；过滤由 caller 走 episodes 查询（listCanvasProjectsByDrama）。
        list: () => db.listCanvasProjects(),
        listSummaries: (filter?: CanvasProjectFilter) => db.listCanvasProjectSummaries(filter),
        get: (id) => db.getCanvasProject(id),
        getH3ProductionRequirements: (projectId, project) => requirementsFrom(projectId, "published_json", project),
        getH3DraftRequirements: (projectId, project) => requirementsFrom(projectId, "draft_json", project),
        // 分镜格 = 制作稿 shot.keyframes 的派生视图：每次读取时现算，画布上的副本不作为权威。
        getStoryboardTrackResolver: (projectId) => {
            const snapshot = productionDraftForCanvas(db, projectId);
            if (!snapshot) return undefined;
            let data: Record<string, any>;
            try { data = JSON.parse(String(snapshot.snapshot)) as Record<string, any>; } catch { return undefined; }
            return segments => derivedStoryboardTracks(data as any, segments);
        },
        create: (project) => db.createCanvasProject(project),
        delete: (id) => db.deleteCanvasProject(id),
        applyOperations: (id, expectedRevision, operations, context) => db.applyCanvasProjectOperations(id, expectedRevision, operations, context),
        writeBackH3Task: (task, binding, output, completion) => db.writeBackH3Task(task, binding, output, completion),
        writeBackCanvasImageTask: (task, input, media) => db.writeBackCanvasImageTask(task, input, media),
        syncProductionAssetImageWriteBack: (writeBack) => syncGeneratedProductionAssetImage(db, writeBack),
        markCanvasImageTaskFailed: (task, input, error) => db.markCanvasImageTaskFailed(task, input, error),
        writeBackCanvasVideoTask: (task, input, media) => db.writeBackCanvasVideoTask(task, input, media),
        markCanvasVideoTaskFailed: (task, input, error) => db.markCanvasVideoTaskFailed(task, input, error),
        writeBackCanvasAudioTask: (task, input, media) => db.writeBackCanvasAudioTask(task, input, media),
        markCanvasAudioTaskFailed: (task, input, error) => db.markCanvasAudioTaskFailed(task, input, error),
        getH3NodeMaterials: (projectId, nodeId, limit, segmentId): H3NodeMaterial[] => db.getH3NodeMaterials(projectId, nodeId, limit, segmentId),
    };
}
