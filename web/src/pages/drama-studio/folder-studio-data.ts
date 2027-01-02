import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { folderInputOutdated,folderSegmentModels,saveFolderSegmentModels,folderHistory,folderHistoryMedia,adoptFolderTake,createFolderEpisode,batchCreateFolderEpisodes,changeFolderEpisodeMembership } from "@/services/folder-project-api";
import { BackendApiError } from "@/services/backend-api";
import type { StudioSegmentVersion, EpisodeSourcePayload } from "./use-studio-data";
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
        const locked=Object.values(snapshot.episodes[ep]?.sceneRecords??{}).some(scene=>scene.clips.some(c=>c.id===segmentId&&c.inputLocked===true));
        await folder.saveFile({ file, baseline: row.text, baselineHash: row.sha256, text,...(locked?{unlockPrompt:true as const}:{}) });
        await folder.refresh();
    }, [folder, snapshot]);

    const pendingCreate=useRef<{key:string;request:import("@/services/folder-project-api").FolderEpisodeCreate}|null>(null);
    const createEpisode = async(title?:string,source?:EpisodeSourcePayload,anchor?:{episodeId:string;position:"before"|"after"})=>{
        if(!snapshot)throw Error("文件工程尚未打开");
        const manifest=snapshot.files.find(row=>row.file==="project.json");
        if(!manifest)throw Error("工程清单缺失");
        const at=anchor?snapshot.project.episodes.indexOf(anchor.episodeId)+(anchor.position==="after"?1:0):snapshot.project.episodes.length;
        const details={title:title?.trim()||`第 ${at+1} 集`,sourceFormat:source?.sourceFormat??"novel" as const,
            sourceText:source?.sourceText??"",...(anchor?{anchor}:{})};
        const key=JSON.stringify([snapshot.directory,snapshot.project.id,title??"",source??null,anchor??null]);
        // A lost response may already have published the new episode; retain
        // the exact original ID and manifest basis for an unchanged retry.
        if(pendingCreate.current?.key!==key)pendingCreate.current={key,request:{episodeId:crypto.randomUUID(),expectedManifestHash:manifest.sha256,...details}};
        let next:Awaited<ReturnType<typeof createFolderEpisode>>;
        try{next=await createFolderEpisode(snapshot.sessionId,pendingCreate.current.request);}
        catch(error){
            // A confirmed manifest conflict proves this new identity was not
            // published. Re-read and permit an explicitly retried request;
            // unknown responses must keep the original replay identity.
            if(error instanceof BackendApiError&&error.status===409&&error.details.code==="FOLDER_EDIT_CONFLICT"&&Array.isArray(error.details.paths)&&error.details.paths.length===1&&error.details.paths[0]==="project.json"){pendingCreate.current=null;await folder.refresh();}
            throw error;
        }
        folder.acceptSnapshot(next);
        pendingCreate.current=null;
        return {id:next.receipt.episodeId,episodeNumber:next.receipt.episodeNumber};
    };

    const pendingBatch=useRef<{key:string;request:import("@/services/folder-project-api").FolderEpisodeBatchCreate}|null>(null);
    const batchCreateEpisodes=async()=>{
        if(!snapshot)throw Error("文件工程尚未打开");
        const manifest=snapshot.files.find(row=>row.file==="project.json");
        if(!manifest)throw Error("工程清单缺失");
        const key=JSON.stringify([snapshot.directory,snapshot.project.id]);
        if(pendingBatch.current?.key!==key){
            const chapters=Object.fromEntries(snapshot.files.filter(row=>/^story\/chapters\/[0-9]+[^/]*\.md$/.test(row.file)&&row.text.trim()).map(row=>[row.file,row.sha256]));
            if(!Object.keys(chapters).length)throw Error("没有章节原文，请在工程的 story/chapters 下保存按章编号的 Markdown 文件");
            pendingBatch.current={key,request:{expectedManifestHash:manifest.sha256,chapters,perEpisode:1}};
        }
        try{
            const next=await batchCreateFolderEpisodes(snapshot.sessionId,pendingBatch.current.request);
            folder.acceptSnapshot(next);pendingBatch.current=null;return next.receipt.created;
        }catch(error){
            if(error instanceof BackendApiError&&error.status===409&&error.details.code==="FOLDER_EDIT_CONFLICT"){pendingBatch.current=null;await folder.refresh();}
            throw error;
        }
    };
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
        addEpisode: (title?:string,source?:EpisodeSourcePayload)=>createEpisode(title,source), batchCreateEpisodes,
        insertEpisode: async (atNo:number,position:"before"|"after",title?:string,_synopsis?:string,source?:EpisodeSourcePayload)=>{
            const anchor=episodes.find(row=>row.no===atNo);
            if(!anchor)throw Error("插入位置已变化，请刷新");
            return createEpisode(title,source,{episodeId:anchor.id,position});
        }, removeEpisode: async (episodeId:string,typedText?:string)=>{
            if(!snapshot)throw Error("文件工程尚未打开");
            const manifest=snapshot.files.find(row=>row.file==="project.json");
            if(!manifest)throw Error("工程清单缺失");
            const next=await changeFolderEpisodeMembership(snapshot.sessionId,{episodeId,expectedManifestHash:manifest.sha256,action:"retire",confirmText:typedText});
            folder.acceptSnapshot(next);
        },
        adaptEpisode: unsupported("改编分集"), extractEpisodeAssets: unsupported("提取资产"),
        writeSegmentPrompt: unsupported("后台撰写提示词"),
        saveSegmentPrompt,
        saveFinalResource: unsupported("归档成片"),
        renameEpisode: async (episodeId: string, title: string) => {
            const clean = title.trim();
            if (!clean) throw Error("标题不能为空");
            if (!snapshot?.episodes[episodeId]) throw Error("分集不存在");
            const file = `episodes/${episodeId}/episode.json`;
            const row = snapshot.files.find(entry => entry.file === file);
            if (!row) throw Error("正式分集文件不存在");
            const manifest = JSON.parse(row.text);
            if (manifest.id !== episodeId) throw Error("分集身份已变化");
            if (manifest.title === clean) return;
            // Save the consumed manifest, not the projected episode with its
            // derived shots and selections. The existing three-way merge
            // preserves independent canvas layout and directing-rule edits.
            await folder.saveFile({file,baseline:row.text,baselineHash:row.sha256,
                text:JSON.stringify({...manifest,title:clean},null,2)+"\n"});
        },
        listSegmentVideoVersions: async (episodeId:string,clipId:string):Promise<StudioSegmentVersion[]> => {
            if(!snapshot)throw Error("文件工程尚未打开");
            const target={episodeId,clipId},history=await folderHistory(snapshot.sessionId,target);
            const attempts=new Map(history.attempts.map(a=>[a.id,a]));
            const rows:StudioSegmentVersion[]=history.takes.slice().reverse().map((take,i)=>{
                const attempt=take.attemptId?attempts.get(take.attemptId):undefined;
                const durationMs=take.refinement?.durationMs;
                return {id:take.id,version:i+1,startedAt:take.createdAt,model:attempt?.input.model??take.refinement?.model??"",taskMode:"",
                    status:"success",error:"",source:take.inherited?"inherited":take.refinement?"canvas":take.source==="execution"?"pipeline":"upload",
                    storageKey:"video:"+take.file,url:take.available?folderHistoryMedia(snapshot.sessionId,target,take):"",
                    current:take.selected,durationSec:durationMs?durationMs/1000:null,durationSource:durationMs?"media-file":null,
                    folderSelectionVersion:history.selectionVersion,folderSha256:take.sha256,
                    ...(attempt?{evidence:{authoredPrompt:attempt.input.clip.sourcePrompt,compiledPrompt:attempt.input.clip.compiledPrompt}}:
                        take.refinement?.prompt?{evidence:{compiledPrompt:take.refinement.prompt}}:{})} satisfies StudioSegmentVersion;
            });
            const current=snapshot.episodes[episodeId]?.selections[clipId];
            if(current&&!rows.some(r=>r.current)){
                const media=snapshot.media.find(m=>m.file===current.file);
                if(media)rows.push({id:"selected:"+clipId,version:null,startedAt:"",model:"",taskMode:"",status:"success",error:"",source:"upload",
                    storageKey:"video:"+current.file,url:folder.mediaUrl(current.file)??"",current:true,durationSec:null,durationSource:null,canvasKept:true});
            }
            return rows.reverse();
        },
        setSegmentCurrentVideo: async (episodeId:string,clipId:string,version:StudioSegmentVersion) => {
            if(!snapshot||!version.folderSelectionVersion||!version.folderSha256)throw Error("缺少已复核的历史选片依据");
            const target={episodeId,clipId},history=await folderHistory(snapshot.sessionId,target);
            if(history.selectionVersion!==version.folderSelectionVersion)throw Error("当前选片已变化，请刷新历史版本");
            const take=history.takes.find(t=>t.id===version.id&&t.sha256===version.folderSha256&&t.available);
            if(!take)throw Error("历史视频已变化或不可用");
            const next=await adoptFolderTake(snapshot.sessionId,target,take.id,{selectionVersion:history.selectionVersion,selectionHash:history.selectionHash});
            folder.acceptSnapshot(next);
            return "已切换视频，正式创作稿保持不变";
        },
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
