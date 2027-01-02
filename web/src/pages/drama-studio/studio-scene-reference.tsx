import { useState } from "react";
import { App, Select } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { canvasEntityNodeImage } from "@/lib/canvas/canvas-image-renderability";
import type { CanvasNodeData } from "@/types/canvas";
import { editEpisodeProduction, type EpisodeProduction } from "@/services/backend-api";
import { useBackendStore } from "@/stores/use-backend-store";
import { isSubjectPromptAssembly, pictureBindingPurposes, resolveSubjectPictureBindingIds } from "@basketikun/canvas-agent/drama/production-contract";
import { shotImageThumb } from "./studio-shot-references";
import { refreshStudioClipInputs, studioEpisodeCanvasQuery, studioProductionQuery, type StudioScope } from "./studio-queries";
import type { StudioEpisode } from "./use-studio-data";

type Row = Record<string, any>;
const rows = (v: unknown): Row[] => Array.isArray(v) ? v : [];
const str = (v: unknown) => String(v ?? "");
const key = (p: Row) => str(p.id || p.asset_id);
const isScene = (p: Row) => (p.kind || p.asset_kind) === "scene";

/** Read a production snapshot once. Formal scene usages still take precedence over
 * legacy shotInputs; use the same first-match and binding-order semantics. */
export function shotSceneNameResolver(source: Row, shotInputs: Row = {}, subjects = rows(source.subject_registry), scenes = rows(source.scene_registry)) {
    const plansByAsset = new Map<string, Row>();
    const plansByLegacyId = new Map<string, Row>();
    for (const plan of rows(source.asset_plan).filter(isScene)) {
        const assetId = key(plan);
        if (!plansByAsset.has(assetId)) plansByAsset.set(assetId, plan);
        if (!plansByLegacyId.has(assetId)) plansByLegacyId.set(assetId, plan);
        const entityId = plan.entity_id;
        if (typeof entityId === "string" && !plansByLegacyId.has(entityId)) plansByLegacyId.set(entityId, plan);
    }
    const sceneSubjects = new Map<unknown, Row>();
    for (const subject of subjects) {
        if (subject.kind === "scene" && subject.entityRef?.kind === "scene" && !sceneSubjects.has(subject.id)) {
            sceneSubjects.set(subject.id, subject);
        }
    }
    const sceneById = new Map<unknown, Row>();
    for (const scene of scenes) if (!sceneById.has(scene.id)) sceneById.set(scene.id, scene);
    const planName = (plan: Row) => str(plan.asset_name || plan.name || plan.id);

    return (shot: Row): string => {
        const formal = rows(shot.subject_usages).flatMap(usage => {
            const subject = sceneSubjects.get(usage.subjectId);
            if (!subject) return [];
            const ids = new Set(resolveSubjectPictureBindingIds(subject, usage).bindingIds);
            const assets = rows(subject.pictureBindings).filter(b => ids.has(b.id)).map(b => plansByAsset.get(b.assetId)).filter(Boolean) as Row[];
            return assets.length ? assets.map(planName) : [str(sceneById.get(subject.entityRef.id)?.name || subject.entityRef.id)];
        });
        if (formal.length) return [...new Set(formal)].join(" / ");
        const id = str(shotInputs[str(shot.id)]?.sceneAssetId);
        const plan = plansByLegacyId.get(id);
        if (plan) return planName(plan);
        return id ? str(sceneById.get(id)?.name || id) : "";
    };
}

export function sceneReferenceChoices(production: EpisodeProduction | undefined, nodes: CanvasNodeData[]) {
    const director = production?.draft.director;
    const source = director?.source;
    if (!source || !isSubjectPromptAssembly(source)) return [];
    const subjects = rows(source.subject_registry).filter(s => s.kind === "scene" && s.entityRef?.kind === "scene");
    return rows(source.asset_plan).filter(isScene).flatMap(plan => {
        const assetId = key(plan);
        if (!assetId) return [];
        const entityId = str(plan.entity_id || plan.entityId || assetId);
        const names = rows(source.scene_registry);
        const name = str(plan.asset_name || plan.name || names.find(r => r.id === entityId)?.name || assetId).replace(/^\s*资产图\s*[-－—:：]\s*/, "");
        const candidates = subjects.filter(s => s.entityRef.id === entityId);
        const pictures = candidates.length === 1 ? rows(candidates[0].pictureBindings).filter(b => b.assetId === assetId && pictureBindingPurposes(b).includes("environment")) : [];
        const byAsset = nodes.filter(node => node.type === "scene" && (node.metadata as Row | undefined)?.productionAssetId === assetId);
        const matches = byAsset.length ? byAsset : nodes.filter(node => node.type === "scene" && node.metadata?.productionEntity?.entityId === entityId);
        const media = matches.length === 1 ? canvasEntityNodeImage(matches[0])?.storageKey : undefined;
        const primaryKey = matches.length ? media : director?.assets[assetId]?.storageKey;
        return (pictures.length ? pictures : [undefined]).map((picture: Row | undefined, index: number) => ({
            value: JSON.stringify([assetId, picture?.id || ""]), assetId, pictureBindingId: picture?.id ? str(picture.id) : undefined,
            label: name + (pictures.length > 1 ? " · 图 " + (index + 1) : ""),
            storageKey: picture?.selection?.mode === "selected_result"
                ? (/^image:[^\s]+$/.test(str(picture.selection.resultId)) ? str(picture.selection.resultId) : undefined) : primaryKey,
            disabled: candidates.length > 1 || (picture?.selection?.mode === "selected_result" && !/^image:[^\s]+$/.test(str(picture.selection.resultId))),
        }));
    });
}

/** Shared by the segment and the inline Shot editor. One atomic source write,
 * followed by a scoped refresh; no generation or prompt rewrite request. */
export function StudioSceneReference({ ep, dramaId, segmentId, shotId, shotIds, disabled, onChanged, hideCurrent }: {
    ep: StudioEpisode; dramaId?: string | null; segmentId?: string; shotId?: string; shotIds?: string[]; disabled?: boolean; onChanged?: () => void; hideCurrent?: boolean;
}) {
    const { message } = App.useApp();
    const [saving, setSaving] = useState(false);
    const client = useQueryClient();
    const scope: StudioScope = [useBackendStore(s => s.url), dramaId ?? null];
    const query = studioProductionQuery(scope, ep.id);
    const production = useQuery({ ...query, enabled: false }).data;
    const canvas = useQuery({ ...studioEpisodeCanvasQuery(scope, ep.id, ep.canvasId), enabled: false }).data;
    const director = production?.draft.director;
    const source = director?.source;
    if (!production || !source || !isSubjectPromptAssembly(source)) return null;
    const segment = rows(source.segments).find(s => segmentId ? s.id === segmentId : (s.shot_ids || []).includes(shotId));
    if (!segment) return null;
    const memberIds = (segment.shot_ids || []).map(String) as string[];
    const targets = shotId ? [shotId] : shotIds || memberIds;
    if (!targets.length || targets.some(id => !memberIds.includes(id))) return null;
    const choices = sceneReferenceChoices(production, rows(canvas?.nodes) as CanvasNodeData[]);
    if (!choices.length) return null;
    const names = hideCurrent ? [] : (() => {
        const active = rows(source.shots).filter(s => targets.includes(str(s.id)));
        const scenes = rows(source.scene_registry);
        const sceneName = shotSceneNameResolver(source, director?.shotInputs || {}, undefined, scenes);
        const narrativeScenes = new Map(scenes.map(s => [s.id, s.name]));
        return [...new Set(active.map(s => sceneName(s) || str(narrativeScenes.get(s.scene_id) || s.scene_id)))].filter(Boolean);
    })();
    const busy = saving || Boolean(disabled) || segment.locked === true;
    const label = shotId ? "换本镜场景" : "换整段场景";
    async function save(value: string) {
        if (busy) return;
        const choice = choices.find(c => c.value === value);
        if (!choice || choice.disabled) return;
        setSaving(true);
        try {
            const { production: saved } = await editEpisodeProduction(ep.id, production!.revision, [{
                type: "set_segment_scene_reference", segmentId: str(segment!.id), shotIds: targets, assetId: choice.assetId,
                ...(choice.pictureBindingId && choice.storageKey ? { pictureBindingId: choice.pictureBindingId } : {}),
            }], undefined, true);
            await client.cancelQueries({ queryKey: query.queryKey, exact: true });
            client.setQueryData(query.queryKey, prior => prior && prior.revision > saved.revision ? prior : saved);
            if (ep.canvasId) await refreshStudioClipInputs(client, scope, ep.id, ep.canvasId);
            onChanged?.();
            message.success("场景已更换，原视频保留；请核对视频提示词后生成");
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            if (ep.canvasId) void refreshStudioClipInputs(client, scope, ep.id, ep.canvasId);
        } finally { setSaving(false); }
    }
    return <section data-studio-scene-reference={shotId || "segment"} aria-busy={saving} className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
        {!hideCurrent && <><span className="shrink-0 font-medium">{shotId ? "场景" : "本段场景"}</span>
        <span className="min-w-0 max-w-full truncate text-muted-foreground" title={names.join(" / ")}>{names.join(" / ") || "未指定"}</span></>}
        <Select<string> size="small" className="min-w-0 max-w-full flex-1" style={{ minWidth: 115 }} aria-label={label} placeholder={label} value={null} showSearch virtual={false} optionFilterProp="label"
            disabled={busy} loading={saving} options={choices} onChange={value => void save(value)}
            optionRender={({ data }) => <span className="flex min-w-0 items-center gap-2">{shotImageThumb(data.storageKey)}<span className="min-w-0 truncate">{data.label}{!data.storageKey && " · 未绑定图片"}</span></span>} />
    </section>;
}
