import { App, Button, Input, Select } from "antd";
import { useEffect, useRef, useState } from "react";
import { dramaProductionPlanSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { upsertBackendCanvasFolder } from "@/services/backend-api";
import { useCanvasStore, type CanvasFolder } from "@/stores/canvas/use-canvas-store";
import { SceneProductionSettings } from "@/pages/drama/scene-production-settings";
import { StoredSourceTab } from "@/pages/drama/stored-source-tab";

function workFields(folder: CanvasFolder) {
    const plan = dramaProductionPlanSchema.parse(folder.productionPlan ?? {});
    return {
        expected: folder.updatedAt || folder.createdAt, outline: folder.outline || "", plan,
        themes: (plan.topic.themes.length ? plan.topic.themes : [plan.topic.theme]).filter(Boolean).join("、"),
    };
}

/** An explicit save in the native work settings changes future episode defaults, never existing episode settings. */
export function StudioWorkDetails({ folder, editing = false }: { folder: CanvasFolder; editing?: boolean }) {
    const { message } = App.useApp();
    const [form, setForm] = useState<ReturnType<typeof workFields> | null>(() => editing ? workFields(folder) : null);
    const [chaptersOpen, setChaptersOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [applyDefaults, setApplyDefaults] = useState(Boolean(folder.productionPlan?.confirmedAt && folder.productionPlan.confirmedOutline === folder.outline));
    const target = useRef<HTMLDivElement>(null);
    useEffect(() => { if (editing) target.current?.scrollIntoView({ block: "center" }); }, [editing]);
    const save = async () => {
        if (!form || busy) return;
        const now = new Date().toISOString();
        const themes = [...new Set(form.themes.split(/[、，,]/u).map(v => v.trim()).filter(Boolean))];
        const outline = form.outline.trim();
        const productionPlan = { ...form.plan, topic: { ...form.plan.topic, themes, theme: themes[0] || "" }, confirmedAt: applyDefaults ? now : undefined, confirmedOutline: applyDefaults ? outline : "" };
        setBusy(true);
        try {
            const result = await upsertBackendCanvasFolder({ ...folder, outline, productionPlan, expectedPlanningUpdatedAt: form.expected, updatedAt: now });
            if (!result.ok || result.folder?.id !== folder.id) throw new Error("未收到本剧目的保存回执");
            const saved = result.folder as unknown as CanvasFolder;
            useCanvasStore.setState(s => ({ folders: s.folders.map(f => f.id === saved.id ? saved : f) }));
            setForm(null);
            message.success("作品资料已保存");
        } catch (error) { message.error(error instanceof Error ? error.message : "无法保存作品资料"); }
        finally { setBusy(false); }
    };
    return <div ref={target} className="mt-2 space-y-2 text-xs" data-studio-work-details>
        {!form ? <Button size="small" onClick={() => { setApplyDefaults(Boolean(folder.productionPlan?.confirmedAt && folder.productionPlan.confirmedOutline === folder.outline)); setForm(workFields(folder)); }}>编辑作品资料</Button> : <fieldset disabled={busy} className="grid gap-2">
            <label>题材<Input value={form.themes} placeholder="多个题材用顿号分隔" onChange={e => setForm({ ...form, themes: e.target.value })} /></label>
            {([["logline", "一句话故事"], ["artStyle", "视觉风格"], ["language", "对白语言"]] as const).map(([key, label]) => <label key={key}>{label}<Input value={form.plan.topic[key]} onChange={e => setForm({ ...form, plan: { ...form.plan, topic: { ...form.plan.topic, [key]: e.target.value } } })} /></label>)}
            <label>全剧大纲<Input.TextArea value={form.outline} autoSize={{ minRows: 2, maxRows: 12 }} onChange={e => setForm({ ...form, outline: e.target.value })} /></label>
            <label>制作要求<Input.TextArea value={form.plan.requirements} autoSize={{ minRows: 1, maxRows: 8 }} onChange={e => setForm({ ...form, plan: { ...form.plan, requirements: e.target.value } })} /></label>
            <label>新分集的分镜图<Select className="w-full" aria-label="新分集的分镜图" value={form.plan.storyboardImageMode}
                allowClear placeholder="使用默认设置" options={[{ value: "generate", label: "生成分镜图" }, { value: "skip", label: "只做文字分镜" }]}
                onChange={storyboardImageMode => { setApplyDefaults(true); setForm({ ...form, plan: { ...form.plan, storyboardImageMode } }); }} /></label>
            <SceneProductionSettings value={form.plan} onChange={patch => { setApplyDefaults(true); setForm({ ...form, plan: { ...form.plan, ...patch } }); }} />
            <label className="flex items-center gap-2"><input type="checkbox" checked={applyDefaults} onChange={e => setApplyDefaults(e.target.checked)} />将以上默认设置用于新分集</label>
            <div className="flex flex-wrap gap-2"><Button size="small" disabled={busy} onClick={() => setForm(null)}>取消</Button>
                <Button size="small" type="primary" loading={busy} onClick={() => void save()}>保存作品资料</Button></div>
        </fieldset>}
        <details onToggle={e => setChaptersOpen(e.currentTarget.open)}><summary className="cursor-pointer">原著章节</summary>
            {chaptersOpen && <StoredSourceTab dramaId={folder.id} fallback={<p>尚无已导入章节</p>} />}</details>
    </div>;
}
