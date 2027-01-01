import { useCallback, useEffect, useMemo, useState } from "react";
import { folderInputOutdated,folderSegmentModels,saveFolderSegmentModels } from "@/services/folder-project-api";
import type { StudioProjectProvider } from "./studio-project-source";
import { folderStudioAssets, folderStudioClipMedia, folderStudioEpisodes, folderStudioProduction } from "./folder-studio-adapter";

type FolderState = React.ComponentProps<typeof StudioProjectProvider> extends { children?: React.ReactNode } ? any : never;
export type FolderStudioContextValue = {
    directory: string;
    snapshot: import("@/services/folder-project-api").FolderSnapshot | null;
    loading: boolean;
    error: string;
    refresh: () => Promise<void>;
    acceptSnapshot: (snapshot: import("@/services/folder-project-api").FolderSnapshot) => void;
    saveFile: (draft: import("@/services/folder-project-api").FolderDraft) => Promise<import("@/services/folder-project-api").FolderSnapshot>;
    mediaUrl: (file: string) => string | undefined;
    sourceFile: (file: string) => string | undefined;
};

const unsupported = (action: string) => async () => { throw new Error(`文件工程暂不支持「${action}」，请通过正式文件工程入口操作`); };

/** Same view model as useStudioData, derived only from folder files. */
export function useFolderStudioData(folder: FolderStudioContextValue, episodeId: string | null) {
    const snapshot = folder.snapshot;
    const episodes = useMemo(() => snapshot ? folderStudioEpisodes(snapshot) : [], [snapshot]);
    const assets = useMemo(() => snapshot ? folderStudioAssets(snapshot) : [], [snapshot]);
    const currentEpisodeId = episodeId && snapshot?.episodes[episodeId] ? episodeId : episodes[0]?.id ?? null;
    const [outdated, setOutdated] = useState<Record<string, boolean>>({});
    useEffect(() => {
        if (!snapshot || !currentEpisodeId) { setOutdated({}); return; }
        const controller = new AbortController();
        void folderInputOutdated(snapshot.sessionId, currentEpisodeId, controller.signal)
            .then(result => { if (!controller.signal.aborted) setOutdated(result.outdated); })
            .catch(() => { if (!controller.signal.aborted) setOutdated({}); });
        return () => controller.abort();
    }, [snapshot?.sessionId, snapshot?.revision, currentEpisodeId]);
    const production = useMemo(() => snapshot && currentEpisodeId ? folderStudioProduction(snapshot, currentEpisodeId) : undefined, [snapshot, currentEpisodeId]);
    const clipMedia = useMemo(() => snapshot && currentEpisodeId ? folderStudioClipMedia(snapshot, currentEpisodeId, outdated) : [], [snapshot, currentEpisodeId, outdated]);

    const saveSegmentPrompt = useCallback(async (ep: string, segmentId: string, text: string, _custom: boolean, _write?: unknown, baseline?: string) => {
        if (!snapshot) throw new Error("文件工程尚未打开");
        const file = `episodes/${ep}/prompts/${segmentId}.md`;
        const row = snapshot.files.find(entry => entry.file === file);
        if (!row) throw new Error(`正式提示词文件不存在：${file}`);
        if (baseline !== undefined && baseline !== row.text) throw new Error("提示词文件已被外部修改，请先刷新并复核差异");
        await folder.saveFile({ file, baseline: row.text, baselineHash: row.sha256, text });
        await folder.refresh();
    }, [folder, snapshot]);

    return {
        dramaId: snapshot?.project.id ?? null,
        episodeId: currentEpisodeId,
        episodes, rawEpisodes: episodes, assets,
        stage: "shots" as const, stageReport: undefined, production, batches: [],
        batchesRead: "ready" as const,
        counts: {}, queue: [], inbox: [], clipMedia,
        ambiguousClipTargets: [], clipFailureByTarget: {}, legacyClipHistory: [],
        clipTaskIndex: {
            byTaskId: new Map(), latestByLocation: new Map(), latestWithoutNode: new Map(),
            runningChildren: [], queuedChildren: [], activeParents: [],
        },
        currentSegmentJobs: [], segmentFailureStates: {},
        prodByEpisodeId: currentEpisodeId && production ? { [currentEpisodeId]: production } : {},
        sourceChapterTruth: undefined, firstSampleReady: false,
        loading: folder.loading, episodeListLoading: folder.loading,
        inboxLoading: false, inboxUnavailable: false, detailLoading: false,
        error: folder.error ? new Error(folder.error) : null,
        connected: true,
        refreshAll: folder.refresh,
        addEpisode: unsupported("新增分集"), batchCreateEpisodes: unsupported("批量建集"),
        insertEpisode: unsupported("插入分集"), removeEpisode: unsupported("删除分集"),
        adaptEpisode: unsupported("改编分集"), extractEpisodeAssets: unsupported("提取资产"),
        writeSegmentPrompt: unsupported("后台撰写提示词"),
        saveSegmentPrompt,
        saveFinalResource: unsupported("归档成片"),
        renameEpisode: unsupported("重命名分集"),
        listSegmentVideoVersions: unsupported("列出历史版本"),
        setSegmentCurrentVideo: unsupported("切换选片"),
        listSegmentVideoModels: async (ep:string) => {
            if(!snapshot)throw new Error("文件工程尚未打开");
            return folderSegmentModels(snapshot.sessionId,ep);
        },
        setSegmentVideoModels: async (ep:string,segmentIds:string[],model:string|null) => {
            if(!snapshot)throw new Error("文件工程尚未打开");
            const episode=snapshot.episodes[ep];
            if(!episode)throw new Error("分集不存在");
            const clips=episode.scenes.flatMap(id=>episode.sceneRecords[id].clips);
            const expected=Object.fromEntries(segmentIds.map(id=>[id,clips.find(c=>c.id===id)?.videoModel??null]));
            const saved=await saveFolderSegmentModels(snapshot.sessionId,{episodeId:ep,segmentIds,model,expected});
            folder.acceptSnapshot(saved);
            return {applied:saved.applied,failures:saved.failures};
        },
    };
}
