import { useEffect, useState } from "react";
import {useStudioProjectSource} from "./studio-project-source";
import {folderClipResolution,folderSizeChange} from "./folder-segment-settings";
import {saveFolderSegmentSizes} from "@/services/folder-project-api";
import { fetchStudioClipVideoResolution, saveStudioClipVideoResolution, type StudioClipVideoResolution } from "@/services/backend-api";

type Props = {
    backendUrl: string; episodeId: string; targetId: string; reloadKey: string; disabled?: boolean; onSaved: () => void;
};

export function StudioSegmentResolution(props:Props){
    const source=useStudioProjectSource();
    return source.kind==="folder"?<FolderResolution {...props}/>:<DatabaseResolution {...props}/>;
}

function FolderResolution({episodeId,targetId,disabled,onSaved}:Props){
    const {folder}=useStudioProjectSource();
    const [pending,setPending]=useState(false),[error,setError]=useState("");
    if(!folder.snapshot)return null;
    const data=folderClipResolution(folder.snapshot,episodeId,targetId);
    const current=data.options.find(o=>o.size===data.explicit)?.tier??(data.explicit?"custom":"");
    const change=async(tier:string)=>{
        const snapshot=folder.snapshot;
        if(!snapshot||pending||disabled)return;
        setPending(true);setError("");
        try{folder.acceptSnapshot(await saveFolderSegmentSizes(snapshot.sessionId,folderSizeChange(snapshot,episodeId,[targetId],tier||null)));onSaved();}
        catch(e){setError(e instanceof Error?e.message:String(e));}
        finally{setPending(false);}
    };
    return <div className="inline-flex flex-wrap items-center gap-1.5" data-studio-seg-resolution aria-busy={pending}>
        <label className="inline-flex h-8 items-center gap-1 rounded-[8px] border border-border bg-background px-2 text-[11px] font-semibold text-muted-foreground">
            分辨率 <select aria-label="本段分辨率" value={current} disabled={disabled||pending||folder.loading||!!folder.error||!!folder.conflict}
                className="max-w-[210px] bg-transparent outline-none disabled:opacity-60" onChange={e=>void change(e.target.value)}>
                <option value="">{pending?"保存中…":data.inherited?"跟随默认 · "+data.inherited:"跟随模型默认"}</option>
                {current==="custom"&&<option value="custom" disabled>自定义 · {data.explicit}</option>}
                {data.options.map(o=><option key={o.tier} value={o.tier}>{o.tier} · {o.size}</option>)}
            </select>
        </label>
        {error&&<span role="alert" className="text-[10px] text-rose-500">{error}</span>}
    </div>;
}

function DatabaseResolution({ backendUrl, episodeId, targetId, reloadKey, disabled, onSaved }: Props) {
    const [state, setState] = useState<{ data?: StudioClipVideoResolution; error?: string; reloadKey: string }>();
    const [pending, setPending] = useState(false);
    const [reload, setReload] = useState(0);
    const [writeError, setWriteError] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        setState(undefined);
        fetchStudioClipVideoResolution(episodeId, targetId, controller.signal)
            .then(data => {
                if (controller.signal.aborted) return;
                if (data.ok && Array.isArray(data.options)) setState({ data, reloadKey });
                else setState({ error: "未取得可核实的分辨率设置", reloadKey });
            })
            .catch(() => { if (!controller.signal.aborted) setState({ error: "读取分辨率失败，请重试", reloadKey }); });
        return () => controller.abort();
    }, [backendUrl, episodeId, targetId, reloadKey, reload]);

    const data = state?.reloadKey === reloadKey ? state?.data : undefined;
    const value = data?.explicit ? data.tier ?? "custom" : "";
    const knownSize = data?.effective ? `${data.firstPassEstimate ? "请求 " : ""}${data.effective.width} × ${data.effective.height}` : "";
    const follow = knownSize ? `跟随默认 · ${knownSize}` : "跟随默认（尺寸未知）";
    const reason = data?.reason || state?.error;
    const change = async (raw: string) => {
        if (!data || data.revision === null || disabled || pending) return;
        const tier = raw ? data.options.find(option => option.tier === raw)?.tier : null;
        if (tier === undefined) return;
        setPending(true);
        setWriteError("");
        try {
            await saveStudioClipVideoResolution(episodeId, { targetId, model: data.model, tier, expectedCanvasRevision: data.revision });
            onSaved();
        } catch (error) {
            setWriteError((error as Error).message || "分辨率未保存");
        } finally {
            setPending(false);
            setReload(n => n + 1);
        }
    };
    return (
        <div className="inline-flex flex-wrap items-center gap-1.5" data-studio-seg-resolution aria-busy={!state || pending}>
            <label className="inline-flex h-8 items-center gap-1 rounded-[8px] border border-border bg-background px-2 text-[11px] font-semibold text-muted-foreground">
                分辨率
                <select aria-label="本段分辨率" value={value} onChange={event => void change(event.target.value)}
                    className="max-w-[210px] bg-transparent outline-none disabled:opacity-60"
                    disabled={disabled || pending || !data || data.editable === false || (!data.explicit && !data.options.length)}>
                    <option value="">{pending ? "保存中…" : data ? follow : state?.error ? "读取失败" : "读取中…"}</option>
                    {data?.explicit && !data.tier && <option value="custom" disabled>自定义{knownSize ? ` · ${knownSize}` : ""}</option>}
                    {data?.options.map(option => <option key={option.tier} value={option.tier}>{option.tier}{option.width && option.height ? ` · ${option.firstPassEstimate ? "请求 " : ""}${option.width} × ${option.height}` : " · 待核对"}</option>)}
                </select>
            </label>
            {data?.firstPassEstimate && <span className="text-[10px] text-muted-foreground" title="模型首轮尺寸估算，成片尺寸以实际归档为准">首轮约 {data.firstPassEstimate.width} × {data.firstPassEstimate.height}</span>}
            {reason && <span className="text-[10px] text-muted-foreground">{reason}</span>}
            {(state?.error || data?.capability === "unverified") && <button type="button" className="text-primary" onClick={() => setReload(n => n + 1)}>重新核对</button>}
            {writeError && <span role="alert" className="text-[10px] text-rose-500">{writeError}</span>}
        </div>
    );
}
