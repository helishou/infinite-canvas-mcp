import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Input, Modal, Select } from "antd";
import localforage from "localforage";
import { getCanvasDraftSessionId } from "@/lib/canvas/canvas-draft-session";
import { getBackendUrl } from "@/services/backend-api";
import { useTranslation } from "react-i18next";
import { InfiniteCanvas, type ViewportChangeOptions } from "@/components/canvas/infinite-canvas";
import { ConnectionOverviewPath } from "@/components/canvas/canvas-connections";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { applyFolderReference, folderMedia, previewFolderReference, type FolderDraft, type FolderReferencePlan, type FolderReferenceRequest } from "@/services/folder-project-api";
import type { Position, ViewportTransform } from "@/types/canvas";
import { folderReviewSlots } from "../folder-project/folder-review-slots";
import { FolderReviewPanel } from "../folder-project/review-panel";
import { FolderDeliveryPanel } from "../folder-project/delivery-panel";
import { FolderExecutionPanel } from "../folder-project/execution-panel";
import { folderShotField, folderShotFields, patchFolderShotField } from "../folder-project/shot-fields";
import { folderCanvasGraph, folderCanvasMoveDraft, folderCanvasSceneRequest, type FolderCanvasNode } from "./folder-canvas-model";
import { useStudioProjectSource } from "./studio-project-source";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const draftStore = localforage.createInstance({ name: "infinite-canvas", storeName: "folder_canvas_drafts_v1" });
const initialViewport = { x: 20, y: 20, k: 0.75 };

export function FolderCanvasView({ episodeId, focus, onClose, closeRequest }: { episodeId: string; focus?: string; onClose: () => void; closeRequest: number }) {
    const { t } = useTranslation();
    const label = (key: string) => t("folderProject." + key);
    const source = useStudioProjectSource().folder;
    const snapshot = source.snapshot;
    const [selected, setSelected] = useState<string | null>(null);
    const [tool, setTool] = useState<"select" | "pan">("select");
    const [viewport, setViewport] = useState<ViewportTransform>(initialViewport);
    const viewportRef = useRef(viewport);
    const container = useRef<HTMLDivElement>(null);
    const [positions, setPositions] = useState<Record<string, Position>>({});
    const [saveError, setSaveError] = useState("");
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const [layoutDraft, setLayoutDraft] = useState<FolderDraft | null>(null);
    const [draft, setDraft] = useState<FolderDraft | null>(null);
    const [restored, setRestored] = useState(false);
    const draftKey = snapshot ? JSON.stringify([getBackendUrl(), getCanvasDraftSessionId(), snapshot.directory, snapshot.project.id, episodeId]) : "";
    const writeDrafts = useRef(Promise.resolve<unknown>(undefined));
    useEffect(() => {
        if (!draftKey) return;
        let live = true;
        void draftStore.getItem<{ draft: FolderDraft | null; layout: FolderDraft | null }>(draftKey).then(saved => {
            if (live) { if (saved?.draft) setDraft(saved.draft); if (saved?.layout) setLayoutDraft(saved.layout); setRestored(true); }
        }).catch(error => { if (live) { setSaveError(errorText(error)); setRestored(false); } });
        return () => { live = false; setRestored(false); };
    }, [draftKey]);
    useEffect(() => {
        if (!draftKey || !restored) return;
        writeDrafts.current = writeDrafts.current.catch(() => {}).then(() => draftStore.setItem(draftKey, { draft, layout: layoutDraft })).catch(error => setSaveError(errorText(error)));
    }, [draftKey, restored, draft, layoutDraft]);
    const [reviewOpen, setReviewOpen] = useState(false);
    const [sceneReview, setSceneReview] = useState<{ request: FolderReferenceRequest; plan: FolderReferencePlan; revision: string } | null>(null);
    const drag = useRef<{ id: string; pointer: number; start: Position; origin: Position; current: Position; base: NonNullable<typeof snapshot> } | null>(null);
    const graph = useMemo(() => snapshot ? folderCanvasGraph(snapshot, episodeId) : { nodes: [], connections: [] }, [snapshot, episodeId]);
    const nodes = useMemo(() => graph.nodes.map(node => positions[node.id] ? { ...node, position: positions[node.id] } : node), [graph.nodes, positions]);
    const byId = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes]);
    const recoveredNode = !selected && draft ? nodes.find(node => node.kind === "clip" &&
        (draft.file === `episodes/${episodeId}/prompts/${node.clip.id}.md` || draft.file === `episodes/${episodeId}/scenes/${node.sceneId}.json`)) : undefined;
    const active = selected ? byId.get(selected) ?? recoveredNode : recoveredNode;
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const ep = snapshot?.episodes[episodeId];
    const select = (id: string | null) => {
        if (!restored || draft || layoutDraft || busyRef.current) return;
        setSelected(id);
    };
    const updateViewport = useCallback((next: ViewportTransform, _options?: ViewportChangeOptions) => {
        viewportRef.current = next;
        setViewport(next);
    }, []);
    const locate = useCallback((node: FolderCanvasNode) => {
        const width = container.current?.clientWidth ?? 800, height = container.current?.clientHeight ?? 600;
        const k = Math.max(.3, Math.min(1, width / (node.width + 120), height / (node.height + 120)));
        updateViewport({ x: (width - node.width * k) / 2 - node.position.x * k, y: (height - node.height * k) / 2 - node.position.y * k, k });
    }, [updateViewport]);
    useEffect(() => {
        if (!focus) return;
        const node = graph.nodes.find(n => n.kind === "clip" && n.clip.id === focus);
        if (node) { setSelected(node.id); locate(node); }
    // Do not recenter on every file refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [focus, episodeId, Boolean(snapshot)]);
    useEffect(() => {
        const protect = (event: BeforeUnloadEvent) => {
            if (draft || layoutDraft || busyRef.current) { event.preventDefault(); event.returnValue = ""; }
        };
        window.addEventListener("beforeunload", protect);
        return () => window.removeEventListener("beforeunload", protect);
    }, [draft, layoutDraft]);
    const act = async (fn: () => Promise<void>) => {
        if (busyRef.current) return;
        busyRef.current = true; setBusy(true); setSaveError("");
        try { await fn(); } catch (error) { setSaveError(errorText(error)); }
        finally { busyRef.current = false; setBusy(false); }
    };
    const saveDraft = (pending: FolderDraft, isLayout: boolean) => act(async () => {
        await writeDrafts.current;
        await source.saveFile(pending);
        if (isLayout) { setLayoutDraft(null); setPositions({}); } else setDraft(null);
    });
    const onNodeDown = (event: React.PointerEvent<HTMLElement>, node: FolderCanvasNode) => {
        if (!snapshot || !restored || busyRef.current || draft || layoutDraft || tool === "pan" || event.pointerType === "touch" || event.button !== 0 || (event.target as Element).closest("button,video")) return;
        event.preventDefault(); event.stopPropagation();
        setSelected(node.id);
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: node.id, pointer: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: node.position, current: node.position, base: snapshot };
    };
    const onNodeMove = (event: React.PointerEvent<HTMLElement>) => {
        const d = drag.current;
        if (!d || d.pointer !== event.pointerId) return;
        const k = viewportRef.current.k;
        d.current = { x: Math.round(d.origin.x + (event.clientX - d.start.x) / k), y: Math.round(d.origin.y + (event.clientY - d.start.y) / k) };
        setPositions({ [d.id]: d.current });
    };
    const onNodeUp = (event: React.PointerEvent<HTMLElement>) => {
        const d = drag.current;
        if (!d || d.pointer !== event.pointerId) return;
        drag.current = null;
        if (d.origin.x === d.current.x && d.origin.y === d.current.y) { setPositions({}); return; }
        try {
            const next = folderCanvasMoveDraft(d.base, episodeId, d.id, d.current);
            setLayoutDraft(next);
            void saveDraft(next, true);
        } catch (error) { setSaveError(errorText(error)); setPositions({}); }
    };
    const changeReference = (assetNodeId: string, targetNodeId: string) => {
        if (!snapshot || !restored || draft || layoutDraft || busyRef.current) return;
        const from = byId.get(assetNodeId), to = byId.get(targetNodeId);
        const request = from && to && folderCanvasSceneRequest(episodeId, from, to);
        if (!request) { setSaveError(label("canvasSceneOnly")); return; }
        void act(async () => {
            const plan = await previewFolderReference(snapshot.sessionId, request);
            setSceneReview({ request, plan, revision: snapshot.revision });
        });
    };
    const close = () => {
        if (!restored || draft || layoutDraft || busyRef.current) { setSaveError(label("saveBeforeEdit")); return; }
        void act(async () => {
            await writeDrafts.current;
            await draftStore.removeItem(draftKey);
            onClose();
        });
    };
    const handledClose = useRef(closeRequest);
    useEffect(() => {
        if (handledClose.current !== closeRequest) { handledClose.current = closeRequest; close(); }
    });
    const editSource = (file: string, text: string) => {
        const row = snapshot?.files.find(f => f.file === file);
        if (!restored || !row || (draft && draft.file !== file)) return;
        if (text === row.text) { setDraft(null); return; }
        setDraft({ file, baseline: draft?.baseline ?? row.text, baselineHash: draft?.baselineHash ?? row.sha256, text });
    };
    if (!snapshot || !ep) return <div className="p-4">{label("canvasUnavailable")} <Button onClick={onClose}>{label("canvasBack")}</Button></div>;
    const promptPath = active?.kind === "clip" ? `episodes/${episodeId}/prompts/${active.clip.id}.md` : "";
    const scenePath = active?.kind === "clip" ? `episodes/${episodeId}/scenes/${active.sceneId}.json` : "";
    const promptFile = snapshot.files.find(f => f.file === promptPath), sceneFile = snapshot.files.find(f => f.file === scenePath);
    const sceneText = draft?.file === scenePath ? draft.text : sceneFile?.text;
    let shots = active?.kind === "clip" ? ep.sceneRecords[active.sceneId]?.shots.filter(s => active.clip.shotIds.includes(s.id)) ?? [] : [];
    if (draft?.file === scenePath && sceneText && active?.kind === "clip") {
        try { shots = JSON.parse(sceneText).shots.filter((s: typeof shots[number]) => active.clip.shotIds.includes(s.id)); } catch { /* preserve previously loaded rows */ }
    }
    return <div data-testid="folder-canvas-view" data-drafts-ready={restored} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card p-2" data-canvas-no-zoom>
            <Button onClick={close} disabled={busy || !restored}>{label("canvasBack")}</Button>
            <span className="min-w-0 truncate font-semibold">{ep.title} · {label("canvasTitle")}</span>
            <Select aria-label={label("canvasLocate")} className="min-w-36" placeholder={label("canvasLocate")} value={active?.kind === "clip" ? active.id : undefined} disabled={!restored || !!draft || !!layoutDraft || busy}
                options={graph.nodes.filter(n => n.kind === "clip").map(n => ({ value: n.id, label: n.title }))}
                onChange={id => { const n = byId.get(id); if (n) { select(id); locate(n); } }} />
            <Button type={tool === "select" ? "primary" : "default"} onClick={() => setTool("select")}>{label("canvasSelect")}</Button>
            <Button type={tool === "pan" ? "primary" : "default"} onClick={() => setTool("pan")}>{label("canvasPan")}</Button>
            <Button onClick={() => updateViewport(initialViewport)}>{Math.round(viewport.k * 100)}%</Button>
            <Button disabled={busy || !!draft || !!layoutDraft} onClick={() => setReviewOpen(true)}>{t("studioLayout.finalPreviewCurrentSegments")}</Button>
            <FolderDeliveryPanel snapshot={snapshot} episodeId={episodeId} enabled={restored && !busy && !draft && !layoutDraft} />
            <span className="text-xs text-muted-foreground">{label("canvasHint")}</span>
        </div>
        {!restored && !saveError && <div className="px-3 py-1 text-xs text-muted-foreground">{label("canvasLoading")}</div>}
        {saveError && <Alert type="error" showIcon title={saveError} closable onClose={() => setSaveError("")} />}
        {draft && !active && <div className="flex gap-2 p-2"><Button disabled={busy} onClick={() => void saveDraft(draft, false)}>{label("canvasSave")}</Button><Button disabled={busy} onClick={() => setDraft(null)}>{label("canvasDiscard")}</Button></div>}
        {layoutDraft && !busy && <div className="flex items-center gap-2 border-b p-2"><Button onClick={() => void saveDraft(layoutDraft, true)}>{label("canvasSave")}</Button><Button onClick={() => { setLayoutDraft(null); setPositions({}); }}>{label("canvasDiscard")}</Button></div>}
        <div className="flex min-h-0 flex-1">
            <div className="min-w-0 flex-1">
                <InfiniteCanvas containerRef={container} viewportRef={viewportRef} tool={tool} onViewportChange={updateViewport} onCanvasDeselect={() => select(null)}>
                    <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden>
                        {graph.connections.map(c => {
                            const from = byId.get(c.fromNodeId), to = byId.get(c.toNodeId);
                            return from && to ? <ConnectionOverviewPath key={c.id} connection={c} from={from} to={to} active={selected === from.id || selected === to.id} theme={theme} onSelect={() => select(to.id)} /> : null;
                        })}
                    </svg>
                    {nodes.map(node => <article key={node.id} data-node-id={node.id} data-folder-node-kind={node.kind}
                        className={`absolute flex flex-col overflow-hidden rounded-xl border bg-card shadow-sm ${selected === node.id ? "border-primary ring-2 ring-primary/30" : "border-border"}`}
                        style={{ left: node.position.x, top: node.position.y, width: node.width, height: node.height }}
                        onDragOver={event => { if (node.kind === "clip" && restored && !draft && !layoutDraft && !busy && event.dataTransfer.types.includes("application/x-folder-canvas-node")) event.preventDefault(); }}
                        onDrop={event => { event.stopPropagation(); event.preventDefault(); changeReference(event.dataTransfer.getData("application/x-folder-canvas-node"), node.id); }}>
                        <header className="flex shrink-0 cursor-move touch-none items-center justify-between gap-2 border-b px-2 py-1.5"
                            onPointerDown={e => onNodeDown(e, node)} onPointerMove={onNodeMove} onPointerUp={onNodeUp}
                            onPointerCancel={() => { drag.current = null; setPositions({}); }}>
                            <strong className="truncate text-sm">{node.title}</strong>
                            {node.kind === "clip" && <span className="text-xs">{node.duration}s</span>}
                        </header>
                        {node.kind === "asset" ? <>
                            <img loading="lazy" className="min-h-0 flex-1 object-contain" src={folderMedia(snapshot, node.file)} alt={node.title} draggable={false} onClick={() => select(node.id)} />
                            <button type="button" draggable={node.assetKind === "scene"} className="shrink-0 border-t px-2 py-1 text-xs" onClick={() => select(node.id)}
                                onDragStart={event => { event.dataTransfer.setData("application/x-folder-canvas-node", node.id); event.dataTransfer.effectAllowed = "link"; }}>{node.lookId}{node.assetKind === "scene" ? " · " + label("canvasDragReference") : ""}</button>
                        </> : <>
                            <button disabled={!restored || busy} onClick={() => select(node.id)} className="flex min-h-0 flex-1 flex-col items-center justify-center bg-muted/50 p-2 text-left">
                                {ep.selections[node.clip.id] && folderMedia(snapshot, ep.selections[node.clip.id].file) ? <span className="text-xs">{label("canvasHasVideo")}</span> : <span>{label("canvasNoVideo")}</span>}
                                <span className="mt-1 line-clamp-2 text-xs">{ep.prompts[node.clip.id]}</span>
                            </button>
                            <div className="flex shrink-0 gap-1 overflow-hidden px-2 py-1">
                                {node.references.map(pic => <img loading="lazy" key={pic.picture} className="size-9 rounded object-cover" src={folderMedia(snapshot, pic.file)} alt={`Picture ${pic.picture}: ${pic.name}`} title={`Picture ${pic.picture}: ${pic.name}`} draggable={false} />)}
                            </div>
                            <button disabled={!restored || busy} className="shrink-0 border-t px-2 py-1 text-xs" onClick={() => select(node.id)}>{label("canvasEditClip")}</button>
                        </>}
                    </article>)}
                </InfiniteCanvas>
            </div>
            {active && <aside className="w-[min(38%,480px)] min-w-52 shrink-0 overflow-auto border-l bg-card p-3" data-canvas-no-zoom>
                <div className="flex items-center justify-between"><strong>{active.title}</strong><Button size="small" disabled={!!draft || !!layoutDraft || busy} onClick={() => select(null)}>×</Button></div>
                {active.kind === "asset" ? <div className="space-y-2">
                    <img className="max-h-64 w-full object-contain" src={folderMedia(snapshot, active.file)} alt={active.title} />
                    {active.assetKind === "scene" && <Select className="w-full" placeholder={label("canvasReplaceTarget")} disabled={busy}
                        options={nodes.filter(n => n.kind === "clip").map(n => ({ value: n.id, label: n.title }))}
                        onChange={id => changeReference(active.id, id)} />}
                </div> : <div className="space-y-3">
                    {ep.selections[active.clip.id] && folderMedia(snapshot, ep.selections[active.clip.id].file) && <video className="w-full" controls src={folderMedia(snapshot, ep.selections[active.clip.id].file)} />}
                    {snapshot.references.find(r => r.episodeId === episodeId && r.clipId === active.clip.id)?.issues?.map((issue, i) => <Alert key={i} type="warning" title={issue.message} />)}
                    <h3>{label("canvasPrompt")}</h3>
                    <Input.TextArea aria-label={label("canvasPrompt")} rows={7} value={draft?.file === promptPath ? draft.text : promptFile?.text ?? ""} disabled={!restored || busy || !promptFile || !!layoutDraft || !!draft && draft.file !== promptPath} onChange={e => editSource(promptPath, e.target.value)} />
                    <details><summary>{label("shot")} · {shots.length}</summary>
                        {shots.map(shot => <div key={shot.id} className="space-y-1 border-b py-2"><strong>{shot.id} · {shot.duration}s</strong>
                            {folderShotFields.map(field => {
                                const value = folderShotField(shot, field);
                                return <label key={field} className="block text-xs">{label(field)}
                                    <Input.TextArea rows={2} value={value.value} disabled={!restored || !sceneText || !value.editable || busy || !!layoutDraft || !!draft && draft.file !== scenePath}
                                        onChange={e => { const text = patchFolderShotField(sceneText!, shot.id, field, e.target.value); if (text !== null) editSource(scenePath, text); }} />
                                </label>;
                            })}
                        </div>)}
                    </details>
                    {draft && <div className="flex gap-2"><Button type="primary" disabled={busy} onClick={() => void saveDraft(draft, false)}>{label("canvasSave")}</Button><Button disabled={busy} onClick={() => setDraft(null)}>{label("canvasDiscard")}</Button></div>}
                    <FolderExecutionPanel key={active.clip.id} snapshot={snapshot} episodeId={episodeId} clipId={active.clip.id} hasDraft={!!draft || !!layoutDraft} selected={!!ep.selections[active.clip.id]} enabled={restored && !busy && !sceneReview} accept={next => source.acceptSnapshot(next)} />
                </div>}
            </aside>}
        </div>
        {reviewOpen && <FolderReviewPanel title={ep.title} slots={folderReviewSlots(snapshot, episodeId)} onClose={() => setReviewOpen(false)} />}
        <Modal open={!!sceneReview} title={label("changeScene")} onCancel={() => setSceneReview(null)} onOk={() => {
            if (!sceneReview?.plan.planId || sceneReview.revision !== snapshot.revision) return;
            void act(async () => { source.acceptSnapshot(await applyFolderReference(snapshot.sessionId, sceneReview.request, sceneReview.plan.planId!)); setSceneReview(null); });
        }} confirmLoading={busy} okButtonProps={{ disabled: !sceneReview?.plan.planId || sceneReview.revision !== snapshot.revision }} okText={label("applyChange")}>
            {sceneReview && <div className="space-y-2">
                <p>{label("affectedClips")}: {sceneReview.plan.affected.length} · {label("reviewPrompts")}: {sceneReview.plan.affected.filter(a => a.promptReviewRequired).length}</p>
                <p>{label("keptSelections")}: {sceneReview.plan.affected.filter(a => a.selectedMediaRetained).length}</p>
                {sceneReview.plan.blockers.flatMap(row => row.issues.map((issue, i) => <Alert key={row.clipId + i} type="error" title={issue.message} />))}
                {sceneReview.revision !== snapshot.revision && <Alert type="warning" title={label("externalPending")} />}
            </div>}
        </Modal>
    </div>;
}
