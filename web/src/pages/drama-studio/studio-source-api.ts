import { useMemo } from "react";
import { useStudioProjectSource } from "./studio-project-source";
import { folderStudioProduction } from "./folder-studio-adapter";
import type { FolderSnapshot } from "@/services/folder-project-api";
import {
    fetchBackendProject as dbFetchBackendProject,
    fetchBackendTasks as dbFetchBackendTasks,
    fetchEpisodeProduction as dbFetchEpisodeProduction,
    editEpisodeProduction as dbEditEpisodeProduction,
    prepareProductionTargets as dbPrepareProductionTargets,
    startCanvasGeneration as dbStartCanvasGeneration,
    startCanvasGenerationBatch as dbStartCanvasGenerationBatch,
} from "@/services/backend-api";

export const databaseStudioApi = {
    kind: "database" as const,
    fetchEpisodeProduction: dbFetchEpisodeProduction,
    fetchBackendProject: dbFetchBackendProject,
    fetchBackendTasks: dbFetchBackendTasks,
    editEpisodeProduction: dbEditEpisodeProduction,
    prepareProductionTargets: dbPrepareProductionTargets,
    startCanvasGeneration: dbStartCanvasGeneration,
    startCanvasGenerationBatch: dbStartCanvasGenerationBatch,
};

/** Pure source routing: folder reads are derived from formal files, folder writes
 * never touch SQLite or launch generation. Exported for direct unit testing. */
export function createStudioSourceApi(snapshot: FolderSnapshot | null) {
    if (!snapshot) return databaseStudioApi;
    const blocked = (action: string) => async (..._args: any[]): Promise<never> => {
        throw new Error(`文件工程暂不支持「${action}」，请通过正式文件工程入口或命令行操作；不会写入数据库`);
    };
    return {
        kind: "folder" as const,
        fetchEpisodeProduction: async (episodeId: any) => {
            const id = typeof episodeId === "string" ? episodeId : String((episodeId as any)?.episodeId ?? "");
            return { ok: true, production: folderStudioProduction(snapshot, id) };
        },
        fetchBackendProject: async (..._args: any[]) => ({
            ok: true,
            project: { id: snapshot.project.id, title: snapshot.project.title, revision: 0, nodes: [], edges: [] },
        }),
        fetchBackendTasks: async (..._args: any[]) => ({ ok: true, tasks: [] }),
        editEpisodeProduction: blocked("数据库制作稿编辑"),
        prepareProductionTargets: blocked("画布投影"),
        startCanvasGeneration: blocked("数据库生成任务"),
        startCanvasGenerationBatch: blocked("数据库批量生成"),
    };
}

/** Source-aware service seam for sub-panels that still call database endpoints
 * directly. Database calls stay byte-identical; folder calls never touch SQLite. */
export function useStudioSourceApi() {
    const source = useStudioProjectSource();
    const snapshot = source.kind === "folder" ? source.folder.snapshot : null;
    return useMemo(() => createStudioSourceApi(snapshot), [snapshot]);
}
