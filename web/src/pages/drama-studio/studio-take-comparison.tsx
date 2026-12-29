import { useState } from "react";
import type { StudioSegmentVersion } from "./use-studio-data";
import { compareTakeEvidence } from "./studio-version-clip-videos";

function takeLabel(take: StudioSegmentVersion) {
    return take.version !== null ? `V${take.version}` : "画布留存";
}

function Evidence({ take, current }: { take: StudioSegmentVersion; current?: boolean }) {
    return <div className="min-w-0 rounded-lg border border-border p-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
            <strong>{takeLabel(take)} · {current ? "当前选片" : "历史版本"}</strong>
            <span className="text-muted-foreground">{take.durationSource === "media-file" && take.durationSec !== null ? `${take.durationSec} 秒` : "实际时长未归档"}</span>
        </div>
        <p className="mt-1 break-words text-muted-foreground">{take.model || "模型未记录"}{take.startedAt ? " · " + new Date(take.startedAt).toLocaleString("zh-CN", { hour12: false }) : ""}</p>
        {take.previewOnlyReason && <p className="mt-1 text-muted-foreground">{take.previewOnlyReason}</p>}
        <details className="mt-2">
            <summary className="cursor-pointer">当时的编辑正文与提交内容</summary>
            <p className="mt-2 font-medium">当时编辑正文</p>
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">{take.evidence?.authoredPrompt ?? "历史记录未保存"}</pre>
            <p className="mt-2 font-medium">当时编译正文</p>
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">{take.evidence?.compiledPrompt ?? "历史记录未保存"}</pre>
            {take.evidence?.providerPrompt != null && <>
                <p className="mt-2 font-medium">记录的引擎提交正文</p>
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">{take.evidence.providerPrompt}</pre>
            </>}
        </details>
    </div>;
}

function TakeVideo({ take, label }: { take: StudioSegmentVersion; label: string }) {
    const [unavailable, setUnavailable] = useState(false);
    return <div className="min-w-0">
        <div className="mb-1 text-xs font-medium">{label}</div>
        <video key={take.url} src={take.url} controls playsInline preload="metadata"
            aria-label={label} onError={() => setUnavailable(true)}
            className="aspect-video w-full rounded-lg border border-border bg-black" />
        {unavailable && <p role="status" className="mt-1 text-xs text-muted-foreground">此归档视频暂不可播放</p>}
    </div>;
}

/** Read-only comparison of two take receipts from the already owner-scoped history.
 * Equal storage keys share a single player; distinct receipts still retain their metadata. */
export function StudioTakeComparison({ selected, historical, inputOutdated }: {
    selected: StudioSegmentVersion;
    historical: StudioSegmentVersion;
    inputOutdated: boolean;
}) {
    const comparison = compareTakeEvidence(selected, historical);
    const statusText = { same: "相同", different: "不同", unavailable: "未记录，无法核对" };
    return <div className="space-y-3" data-studio-take-comparison>
        <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg bg-muted/30 px-3 py-2 text-xs">
            <span data-studio-take-media-comparison>{comparison.sameStorage ? "两份回执指向同一归档视频" : "两份回执指向不同归档视频"}</span>
            <span>当时编辑正文：{statusText[comparison.authoredPrompt]}</span>
            <span>当时编译正文：{statusText[comparison.compiledPrompt]}</span>
            <span>记录的引擎正文：{statusText[comparison.providerPrompt]}</span>
        </div>
        {inputOutdated && <p role="status" className="text-xs text-amber-600 dark:text-amber-300">当前选片仍来自旧输入，现行制作稿已修改。</p>}
        {comparison.sameStorage
            ? <TakeVideo key={historical.id} take={historical} label="共同归档视频" />
            : <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <TakeVideo key={selected.id} take={selected} label={`${takeLabel(selected)} 当前选片`} />
                <TakeVideo key={historical.id} take={historical} label={`${takeLabel(historical)} 历史版本`} />
            </div>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Evidence take={selected} current />
            <Evidence take={historical} />
        </div>
        <p className="text-xs text-muted-foreground">只对照已记录的版本，不改变当前选片、制作稿或任务；正文差异不代表视频生成错误。</p>
    </div>;
}
