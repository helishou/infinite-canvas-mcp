import { useState } from "react";
import { App, Select } from "antd";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { nanoid } from "nanoid";
import { Check, X } from "lucide-react";
import { isSubjectPromptAssembly, resolveSubjectPictureBindingIds } from "@basketikun/canvas-agent/drama/production-contract";
import { canvasEntityNodeImage, canvasNodeImage, isEntityAssetNode } from "@/lib/canvas/canvas-image-renderability";
import { subjectDisplayName } from "@/lib/production-source";
import { backendThumbUrl, editEpisodeProduction } from "@/services/backend-api";
import { useBackendStore } from "@/stores/use-backend-store";
import type { CanvasNodeData } from "@/types/canvas";
import { setShotPictureBindingIds, setShotPictureBindingMode, shotPictureBindingMode } from "../drama/subject-picture-selection";
import { refreshStudioQueries, studioEpisodeCanvasQuery, studioProductionQuery, type StudioScope } from "./studio-queries";
import type { StudioEpisode } from "./use-studio-data";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
export const choiceKey = (nodeId: string, resultId?: string) => JSON.stringify([nodeId, resultId]);
const primary = (node: CanvasNodeData) => (isEntityAssetNode(node) ? canvasEntityNodeImage(node) : canvasNodeImage(node))?.storageKey;

// Composition uses an independent asset per binding. Sharing the character's assetId
// between two looks would collapse their resolved media in the compiler manifest.
export function compositionChoices(nodes: CanvasNodeData[]) {
    return nodes.flatMap(node => {
        const title = node.title || node.metadata?.characterName || node.id;
        if (node.type === "character") return rows(node.metadata?.characterImages).flatMap(image => {
            if (!image.storageKey) return [];
            const resultId = node.id + ":character-image:" + image.storageKey;
            return [{ value: choiceKey(node.id, resultId), nodeId: node.id, resultId, storageKey: String(image.storageKey),
                label: title + " · " + (image.outfit || image.name || image.storageKey) }];
        });
        const storageKey = primary(node);
        return storageKey ? [{ value: choiceKey(node.id), nodeId: node.id, resultId: "", storageKey, label: title }] : [];
    });
}

export function shotImageThumb(key?: string) {
    return key ? <img src={backendThumbUrl(key, 120)} alt="" className="size-9 shrink-0 rounded object-contain" /> : null;
}

/** The two Studio Shot editors observe the same episode queries. Write only the edited
 * Shot field, at the revision actually shown; never retry a stale array over a newer edit. */
export function StudioShotReferences({ ep, dramaId, shotId, disabled }: {
    ep: StudioEpisode; dramaId?: string | null; shotId: string; disabled: boolean;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [saving, setSaving] = useState(false);
    const client = useQueryClient();
    const scope: StudioScope = [useBackendStore(state => state.url), dramaId ?? null];
    const productionQuery = studioProductionQuery(scope, ep.id);
    const production = useQuery({ ...productionQuery, enabled: false }).data;
    const canvas = useQuery({ ...studioEpisodeCanvasQuery(scope, ep.id, ep.canvasId), enabled: false });
    const source = production?.draft.director?.source;
    if (!production || !source || !ep.canvasId || !isSubjectPromptAssembly(source)) return null;
    const shot = rows(source.shots).find(row => row.id === shotId);
    if (!shot) return null;
    const revision = production.revision;
    const nodes = rows(canvas.data?.nodes) as CanvasNodeData[];
    const references = rows(shot.reference_requirements);
    const usages = rows(shot.subject_usages);
    const choices = compositionChoices(nodes);
    const byKey = new Map(choices.map(choice => [choice.value, choice]));
    const keyFor = (binding: Row) => binding.sourceNode?.projectId === ep.canvasId
        ? choiceKey(binding.sourceNode.nodeId, binding.selection?.resultId) : "";
    const used = new Set(references.map(keyFor));
    const available = choices.filter(choice => !used.has(choice.value));
    const busy = saving || disabled;
    async function save(patch: Record<string, unknown>) {
        if (busy) return;
        setSaving(true);
        try {
            const { production: saved } = await editEpisodeProduction(ep.id, revision, [{ type: "patch_director_source", entity: "shot", id: shotId, patch }]);
            await client.cancelQueries({ queryKey: productionQuery.queryKey, exact: true });
            client.setQueryData(productionQuery.queryKey, prior => prior && prior.revision > saved.revision ? prior : saved);
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            await refreshStudioQueries(client, scope, { episodeId: ep.id, dramaResources: [] });
        } finally {
            setSaving(false);
        }
    }
    const select = (key: string, previous?: Row) => {
        const choice = available.find(item => item.value === key);
        if (!choice) return;
        const id = previous?.id || "CR:" + shotId + ":" + nanoid();
        const reference = {
            ...(previous || { id, purpose: "构图参考", retain: ["构图", "机位", "主体空间关系"], exclude: ["未登记人物", "身份变化"], requiredForSubmission: true }),
            asset_id: id, asset_version: "node:" + choice.nodeId,
            sourceNode: { projectId: ep.canvasId, nodeId: choice.nodeId },
            selection: choice.resultId ? { mode: "selected_result", resultId: choice.resultId } : { mode: "node_selection" },
        };
        void save({ reference_requirements: previous ? references.map(row => row === previous ? reference : row) : [...references, reference] });
    };
    const picker = (previous?: Row) => {
        const label = t(previous ? "director.crud.replaceImage" : "director.crud.addCompositionReference");
        return <Select<string> className="min-w-0 flex-1" size="small" aria-label={label} placeholder={label} value={null}
            disabled={busy || !available.length} showSearch optionFilterProp="label" options={available}
            optionRender={({ data }) => <span className="flex items-center gap-2">{shotImageThumb(data.storageKey)}{data.label}</span>}
            onChange={key => select(String(key), previous)} />;
    };
    return <section data-studio-shot-references={shotId} aria-busy={saving} className="mt-2 grid min-w-0 gap-2 border-t border-border pt-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
            <span className="font-medium">{t("director.crud.compositionReferences")}</span>
            {picker()}
        </div>
        {canvas.isError ? <button type="button" onClick={() => void canvas.refetch()}>{t("director.atomic.retry")}</button>
            : !choices.length && canvas.data ? <span className="text-muted-foreground">{t("director.crud.noImages")}</span> : null}
        {references.map(ref => {
            const choice = byKey.get(keyFor(ref));
            return <div key={ref.id} data-studio-composition={ref.id} className="flex min-w-0 items-center gap-2">
                {shotImageThumb(choice?.storageKey)}
                <span className="max-w-[35%] truncate">{choice?.label || ref.asset_id}</span>
                {picker(ref)}
                <button type="button" aria-label={t("director.crud.unbindFrame")} disabled={busy} className="rounded p-1.5 hover:bg-muted"
                    onClick={() => void save({ reference_requirements: references.filter(row => row !== ref) })}><X className="size-4" /></button>
            </div>;
        })}
        {usages.map(usage => {
            const subject = rows(source.subject_registry).find(item => item.id === usage.subjectId);
            if (!subject || usage.presentation !== "visible" || !rows(subject.pictureBindings).length) return null;
            const selected = resolveSubjectPictureBindingIds(subject, usage).bindingIds;
            const change = (next: Row) => void save({ subject_usages: usages.map(row => row === usage ? next : row) });
            return <div key={subject.id} data-studio-shot-subject={subject.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span>{subjectDisplayName(source, subject.id)}</span>
                {rows(subject.pictureBindings).map(binding => {
                    const node = binding.sourceNode?.projectId === ep.canvasId ? nodes.find(item => item.id === binding.sourceNode.nodeId) : undefined;
                    const image = byKey.get(keyFor(binding));
                    const key = image?.storageKey || (node && binding.selection?.mode === "node_selection" ? primary(node) : undefined);
                    const label = image?.resultId ? image.label : t("director.crud.purpose." + binding.provides?.[0], { defaultValue: String(binding.id) });
                    const checked = selected.includes(binding.id);
                    return <button type="button" key={binding.id} disabled={busy} aria-pressed={checked} data-studio-shot-binding={binding.id}
                        className="flex max-w-full items-center gap-1 rounded border border-border p-1 aria-pressed:border-primary aria-pressed:bg-primary/5 disabled:opacity-60"
                        onClick={() => change(setShotPictureBindingIds(usage, checked ? selected.filter(id => id !== binding.id) : [...selected, binding.id]))}>
                        {shotImageThumb(key)}<span className="truncate">{label}</span>{checked && <Check className="size-3 shrink-0 text-primary" />}
                    </button>;
                })}
                {shotPictureBindingMode(usage) === "explicit" && <button type="button" disabled={busy} className="text-muted-foreground hover:text-foreground"
                    onClick={() => change(setShotPictureBindingMode(subject, usage, "default"))}>{t("director.workspace.pictureBindingModeDefault")}</button>}
            </div>;
        })}
    </section>;
}
