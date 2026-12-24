import { useState } from "react";
import { App, Select } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { isSubjectPromptAssembly } from "@basketikun/canvas-agent/drama/production-contract";
import {
    buildShotStoryboardOperation, shotStoryboardImageEnabled, shotStoryboardState, type ShotStoryboardChoice,
} from "@/lib/production-shot-storyboard";
import { backendMediaUrl, backendThumbUrl, editEpisodeProduction } from "@/services/backend-api";
import { useBackendStore } from "@/stores/use-backend-store";
import type { CanvasNodeData } from "@/types/canvas";
import { choiceKey, compositionChoices, shotImageThumb } from "./studio-shot-references";
import { refreshStudioQueries, studioEpisodeCanvasQuery, studioProductionQuery, type StudioScope } from "./studio-queries";
import type { StudioEpisode } from "./use-studio-data";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];

/**
 * 制作台段详情 · 镜头卡上的分镜图：显示该镜 Shot 的分镜关键帧，并支持绑定 / 更换 / 移除 / 预览。
 * 通过 replace_director_clip_storyboard 写入制作稿，由后端把分镜格投影到绑定 Clip。
 */
export function StudioShotStoryboardFrame({ ep, dramaId, segmentId, shotId, shotNo, disabled, onChanged, onPreview }: {
    ep: StudioEpisode;
    dramaId?: string | null;
    segmentId: string;
    shotId: string;
    shotNo?: string | number;
    disabled?: boolean;
    onChanged?: () => void;
    onPreview?: (url: string, caption: string) => void;
}) {
    const { message } = App.useApp();
    const [saving, setSaving] = useState(false);
    const client = useQueryClient();
    const scope: StudioScope = [useBackendStore(state => state.url), dramaId ?? null];
    const productionQuery = studioProductionQuery(scope, ep.id);
    const production = useQuery({ ...productionQuery, enabled: false }).data;
    const canvasQuery = studioEpisodeCanvasQuery(scope, ep.id, ep.canvasId);
    const canvas = useQuery({ ...canvasQuery, enabled: false });
    const source = production?.draft.director?.source;
    if (!production || !source || !ep.canvasId || !isSubjectPromptAssembly(source)) return null;
    const shot = rows(source.shots).find(row => row.id === shotId);
    const director = production.draft?.director;
    if (!shot || !director) return null;

    const revision = production.revision;
    const directorRow = director as unknown as Record<string, any>;
    const nodes = rows(canvas.data?.nodes) as CanvasNodeData[];
    const choices = compositionChoices(nodes);
    const byKey = new Map(choices.map(choice => [choice.value, choice]));
    const state = shotStoryboardState(director, shot);
    const storageKey = state?.storageKey || "";
    const enabled = state ? shotStoryboardImageEnabled(production.draft.settings, state.asset, state.frame) : false;
    const currentChoice = storageKey
        ? choices.find(choice => choice.storageKey === storageKey && (!state?.nodeId || choice.nodeId === state.nodeId)) : undefined;
    const busy = saving || Boolean(disabled);
    const caption = `镜 ${shotNo ?? ""} · 分镜图`.replace(/\s+/g, " ");

    async function save(choice: ShotStoryboardChoice | null) {
        if (busy) return;
        let operation;
        try {
            operation = buildShotStoryboardOperation({
                director: directorRow, projectId: ep.canvasId, segmentId, shot: shot!, shotInput: directorRow.shotInputs?.[shotId], choice,
            });
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            return;
        }
        if (!operation) return;
        setSaving(true);
        try {
            const { production: saved } = await editEpisodeProduction(ep.id, revision, [operation]);
            await client.cancelQueries({ queryKey: productionQuery.queryKey, exact: true });
            client.setQueryData(productionQuery.queryKey, prior => prior && prior.revision > saved.revision ? prior : saved);
            void client.invalidateQueries({ queryKey: canvasQuery.queryKey, exact: true });
            onChanged?.();
            message.success(choice ? "已绑定分镜图" : "已移除分镜图");
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            await refreshStudioQueries(client, scope, { episodeId: ep.id, dramaResources: [] });
        } finally {
            setSaving(false);
        }
    }

    return <section data-studio-shot-storyboard={shotId} aria-busy={saving || undefined} className="mt-2 flex min-w-0 items-start gap-2 border-t border-border pt-2 text-xs">
        <button type="button" data-studio-shot-storyboard-thumb
            disabled={!storageKey || !onPreview}
            title={storageKey ? "查看分镜图" : "未绑定分镜图"}
            aria-label={storageKey ? caption : "未绑定分镜图"}
            onClick={() => { if (storageKey) onPreview?.(backendMediaUrl(storageKey), caption); }}
            className="block h-[62px] w-[110px] shrink-0 overflow-hidden rounded-[8px] border border-border bg-muted/40 disabled:cursor-default">
            {storageKey
                ? <img src={backendThumbUrl(storageKey, 320)} alt={caption} className="size-full object-cover" />
                : <span className="flex size-full items-center justify-center text-[10px] text-muted-foreground">未绑定</span>}
        </button>
        <div className="grid min-w-0 flex-1 gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-medium text-muted-foreground">分镜图</span>
                {state && !enabled ? <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600" title="当前分镜图模式为「跳过」，这张图不会参与生成">不参与生成（分镜图模式：跳过）</span> : null}
            </div>
            <div className="flex min-w-0 items-center gap-1">
                <Select<string> size="small" className="min-w-0 flex-1" aria-label={state ? "更换分镜图" : "绑定分镜图"}
                    placeholder={state ? "更换分镜图" : "选择画布图片绑定"}
                    disabled={busy || !choices.length} showSearch optionFilterProp="label"
                    value={currentChoice?.value ?? undefined} options={choices}
                    optionRender={({ data }) => <span className="flex items-center gap-2">{shotImageThumb(data.storageKey)}{data.label}</span>}
                    onChange={key => { const choice = byKey.get(String(key)); if (choice) void save({ nodeId: choice.nodeId, resultId: choice.resultId || undefined, storageKey: choice.storageKey, label: choice.label }); }} />
                {storageKey ? <button type="button" aria-label="移除分镜图" title="移除分镜图" disabled={busy} className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                    onClick={() => void save(null)}><X className="size-3.5" /></button> : null}
            </div>
            {!choices.length && canvas.data ? <span className="text-[10px] text-muted-foreground">画布里还没有可绑定的图片节点</span> : null}
        </div>
    </section>;
}
