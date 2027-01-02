import type { DramaAssetCoverage, DramaAssetCoverageDemand } from "@/services/backend-api";
import { useState } from "react";

const kindLabel = { character: "角色", scene: "场景", prop: "道具" };
const statusLabel = { registered: "已登记", missing: "缺少登记", ambiguous: "身份待确认", unresolved: "来源未核实" };
const issueLabel: Record<string, string> = { CORRUPT_DRAFT: "制作稿损坏，无法核查", UNAUTHORED_DRAFT: "尚未建立正式制作稿", MISSING_DRAFT: "尚无制作稿", MISSING_SHOTS: "尚未完成分镜" };

export function coverageSummary(report: DramaAssetCoverage) {
    return {
        checked: report.episodes.filter(e => !e.issue).length,
        unchecked: report.episodes.filter(e => e.issue).length,
        unresolved: report.episodes.reduce((sum, e) => sum + (e.issue ? 0 : e.demands.filter(d => d.requiresImage && d.status !== "registered").length), 0),
        voiceOnly: report.episodes.reduce((sum,e) => sum + (e.issue ? 0 : e.demands.filter(d => !d.requiresImage).length), 0),
        canonical: report.catalog.filter(c => c.sourceRole === "canonical").length,
        catalogUnverified: report.catalog.filter(c => c.sourceRole !== "canonical").length,
    };
}
function DemandRow({ demand }: { demand: DramaAssetCoverageDemand }) {
    return <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
        <span className="min-w-0 break-all font-medium">{kindLabel[demand.kind]} · {demand.name}</span>
        <span className="text-muted-foreground">{statusLabel[demand.status]} · {demand.visualShotIds.length} 镜出镜 · {demand.voiceShotIds.length} 镜仅发声</span>
        {!demand.requiresImage && <span className="text-muted-foreground">无需图片</span>}
    </li>;
}

/** Read-only structured-coverage view, not a second asset editor or proof of generated media. */
export function StudioAssetCoverage({ report, loading, failed, onRefresh, onSelectEpisode }: {
    report?: DramaAssetCoverage; loading: boolean; failed: boolean; onRefresh: () => void; onSelectEpisode: (episodeId: string) => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const summary = report ? coverageSummary(report) : undefined;
    return <section data-studio-asset-coverage className="shrink-0 rounded-lg border border-border bg-card px-3 py-2 text-xs" aria-busy={loading}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="font-semibold">全剧资产覆盖检查</span>
            {failed ? <span role="alert" className="text-amber-600">检查失败{report ? "，以下为上次结果" : ""}</span>
                : loading ? <span role="status" className="text-muted-foreground">读取中…</span>
                : !report ? <span className="text-muted-foreground">尚未检查</span> : null}
            {summary && <span className="min-w-0 text-muted-foreground">
                已核查 {summary.checked}/{report!.episodes.length} 集 · 共享源 {summary.canonical} · 待核实源 {summary.catalogUnverified} · 待补登记 {summary.unresolved} · 仅发声 {summary.voiceOnly}
                {summary.unchecked > 0 ? ` · 未核查 ${summary.unchecked} 集` : ""}
            </span>}
            <div className="ml-auto flex shrink-0 gap-2">
                <button type="button" disabled={loading} onClick={onRefresh} className="min-h-9 rounded-md border border-border px-2 hover:bg-muted disabled:opacity-50">重新检查</button>
                <button type="button" aria-expanded={expanded} disabled={!report} onClick={() => setExpanded(v=>!v)} className="min-h-9 rounded-md border border-border px-2 hover:bg-muted disabled:opacity-50">{expanded ? "收起" : "查看全剧"}</button>
            </div>
        </div>
        {expanded && report && <div className="mt-2 max-h-[36vh] overflow-y-auto border-t border-border pt-2">
            <p className="mb-2 text-muted-foreground">仅检查已结构化登记的出镜、场景及道具需求；不代表原文语义完整、图片已生成或视频已验收。</p>
            {!report.episodes.length && <p className="text-muted-foreground">暂无分集可核查</p>}
            {report.episodes.map(ep => {
                const pending = ep.demands.filter(d => d.requiresImage && d.status !== "registered");
                return <div key={ep.episodeId} className="border-b border-border/60 py-2 last:border-0">
                    <div className="flex flex-wrap items-center gap-2">
                        <button type="button" onClick={()=>onSelectEpisode(ep.episodeId)} className="min-h-9 font-medium text-primary hover:underline">第 {ep.episodeNumber} 集</button>
                        {ep.archived && <span className="text-muted-foreground">已归档</span>}
                        {ep.issue ? <span className="text-amber-600">{issueLabel[ep.issue] || "无法核查"}</span> :
                            <span className={pending.length?"text-amber-600":"text-muted-foreground"}>角色 {ep.counts.character} · 场景 {ep.counts.scene} · 道具 {ep.counts.prop} · 共享 {ep.counts.shared} · 待补登记 {pending.length}</span>}
                    </div>
                    {!ep.issue && pending.length > 0 && <ul className="space-y-1">{pending.map((d,i)=><DemandRow key={JSON.stringify([d.kind,d.entityId,d.assetId,d.name,i])} demand={d}/>)}</ul>}
                </div>;
            })}
        </div>}
    </section>;
}
