import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { fetchBackendDramaEpisode, fetchBackendGenerationLogs, fetchBackendProject, fetchDramaEpisodeRunProgress, fetchEpisodeProduction } from "@/services/backend-api";

export type StudioScope = readonly [backendUrl: string, dramaId: string | null];
const ownerKey = ([backendUrl, dramaId]: StudioScope) => ["drama-studio", backendUrl, dramaId] as const;

export const studioDramaKey = (scope: StudioScope, resource: string) => [...ownerKey(scope), "drama", resource] as const;
export const studioEpisodeKey = (scope: StudioScope, episodeId: string | null, resource: string, canvasId?: string | null) =>
    [...ownerKey(scope), "episode", episodeId, resource, ...(canvasId === undefined ? [] : [canvasId])] as const;

export const studioProductionQuery = (scope: StudioScope, episodeId: string | null) => queryOptions({
    queryKey: studioEpisodeKey(scope, episodeId, "production"),
    queryFn: async ({ signal }) => (await fetchEpisodeProduction(episodeId!, signal)).production,
});

/** 整集后台生成（流水线 segment_video + render）的本轮进度；没有登记过整集运行时为 null。 */
export const studioEpisodeRunQuery = (scope: StudioScope, episodeId: string | null) => queryOptions({
    queryKey: studioEpisodeKey(scope, episodeId, "episode-run"),
    queryFn: async ({ signal }) => (await fetchDramaEpisodeRunProgress(scope[1]!, episodeId!, { signal })).progress ?? null,
});

/** Clip cards, episode asset imagery and looks select from one confirmed canvas response. */
export const studioEpisodeCanvasQuery = (scope: StudioScope, episodeId: string | null, canvasId: string | null) => queryOptions({
    queryKey: studioEpisodeKey(scope, episodeId, "canvas", canvasId),
    // Full canvases are needed only in the open Studio views. Do not keep an entire drama in the hidden cache for five minutes.
    gcTime: 30_000,
    queryFn: async ({ signal }) => (await fetchBackendDramaEpisode(episodeId!, signal)).canvas ?? null,
});

export const studioSharedCanvasQuery = (scope: StudioScope, canvasId: string | null) => queryOptions({
    queryKey: [...ownerKey(scope), "shared", canvasId, "canvas"],
    queryFn: async ({ signal }) => (await fetchBackendProject(canvasId!, false, signal)).project,
});
export const studioSharedProductionQuery = (scope: StudioScope, canvasId: string | null) => queryOptions({
    queryKey: [...ownerKey(scope), "shared", canvasId, "production"],
    queryFn: async ({ signal }) => (await fetchEpisodeProduction({ projectId: canvasId! }, signal)).production,
});

/** History uses the physical H3 owner; a Clip ID is local to its node. */
export const studioSegmentHistoryQuery = (
    scope: StudioScope, episodeId: string, canvasId: string, nodeId: string, segmentId: string,
) => queryOptions({
    queryKey: [...studioEpisodeKey(scope, episodeId, "segment-history", canvasId), nodeId, segmentId] as const,
    // Opening the dialog and using its refresh button should always revalidate the history.
    staleTime: 0,
    queryFn: async ({ signal }) => {
        const { logs } = await fetchBackendGenerationLogs({ projectId: canvasId, nodeId, segmentId, limit: 200, mediaDuration: true }, signal);
        return (logs || []).filter((log) => log.projectId === canvasId && log.nodeId === nodeId && log.segmentId === segmentId);
    },
});

type StudioRefresh = { episodeId?: string; dramaResources?: readonly string[] };

/**
 * Acknowledge a write before calling this. Cancel all older reads for this captured owner (even
 * initial reads with no cached result), then mark its inactive queries stale and refresh its active ones.
 * Refreshing an observer directly can target a different drama after navigation.
 */
export async function refreshStudioQueries(client: QueryClient, scope: StudioScope, selection: StudioRefresh = {}) {
    if (!scope[1]) return;
    const filter = {
        queryKey: ownerKey(scope),
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) => {
            const kind = queryKey[3];
            if (selection.dramaResources && kind === "drama") return selection.dramaResources.includes(String(queryKey[4]));
            if (selection.episodeId) return kind === "drama" || (kind === "episode" && queryKey[4] === selection.episodeId);
            return !selection.dramaResources;
        },
    };
    await client.cancelQueries(filter);
    await client.invalidateQueries(filter);
}

/** Refresh only the two authoritative reads affected by a committed H3 reference edit. */
export async function refreshStudioClipInputs(client: QueryClient, scope: StudioScope, episodeId: string, canvasId: string, requireFresh = false) {
    const keys = [
        studioProductionQuery(scope, episodeId).queryKey,
        studioEpisodeCanvasQuery(scope, episodeId, canvasId).queryKey,
    ];
    const filters = keys.map(queryKey => ({ queryKey, exact: true as const }));
    await Promise.all(filters.map(filter => client.cancelQueries(filter)));
    await Promise.all(filters.map(filter => client.invalidateQueries(
        { ...filter, ...(requireFresh ? { refetchType: "all" as const } : {}) },
        { throwOnError: requireFresh },
    )));
}
