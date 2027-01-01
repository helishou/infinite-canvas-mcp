import { useEffect, useRef, useState } from "react";
import { Button, Image, Modal } from "antd";
import { useTranslation } from "react-i18next";
import { useWorkbenchCanvas } from "@/lib/canvas/canvas-host";
import { createCanvasNode, imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { applyBackendCanvasOperations, backendMediaUrl, fetchBackendProject } from "@/services/backend-api";
import {
    adoptRefinement, folderMedia, openRefinement, refinementCandidates, restoreRefinement,
    type FolderSnapshot, type RefinementCandidate, type RefinementWorkspace,
} from "@/services/folder-project-api";
import { useStudioProjectSource } from "./studio-project-source";

export function FolderAssets({ snapshot,onExtract }: { snapshot: FolderSnapshot;onExtract?:()=>void }) {
    const { t } = useTranslation();
    const assets = Object.values(snapshot.assets);
    return <section data-studio-assets className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="flex items-center justify-between gap-2"><h2 className="font-semibold">{t("refinement.assets")}</h2>{onExtract&&<Button onClick={onExtract} data-folder-extract-assets>提取资产（当前 Agent）</Button>}</div>
        <p className="mb-4 text-sm text-muted-foreground">{t(assets.length ? "refinement.hint" : "refinement.empty")}</p>
        <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {assets.flatMap(asset => Object.entries(asset.looks).map(([lookId, value]) => {
                const look = value as Record<string, string>;
                const image = look.portrait || look.main || look.fullbody;
                const category = asset.kind === "character" ? "characters" : asset.kind === "scene" ? "scenes" : "props";
                const file = ["assets", category, asset.id, image].join("/");
                const media = snapshot.media.find(row => row.file === file);
                return <LookCard key={JSON.stringify([asset.id, lookId])} assetId={asset.id} lookId={lookId}
                    name={(asset.name || asset.id) + " · " + (look.name || lookId)} character={asset.kind === "character"}
                    session={snapshot.sessionId} url={media && folderMedia(snapshot, file)} sha={media?.sha256} />;
            }))}
        </div>
    </section>;
}

async function prepareWorkspace({ workspaceId, source }: RefinementWorkspace, name: string, invalid: string) {
    const { project } = await fetchBackendProject(workspaceId);
    if (project.id !== workspaceId || !Array.isArray(project.nodes) || typeof project.revision !== "number") throw Error(invalid);
    const nodes = project.nodes as CanvasNodeData[];
    const existing = nodes.find(node => node.type === CanvasNodeType.Image && node.metadata?.storageKey === source.storageKey);
    if (existing) return existing.id;
    const node = createCanvasNode(CanvasNodeType.Image, { x: 400, y: 300 }, imageMetadata({
        ...source, url: backendMediaUrl(source.storageKey),
    }));
    // A different official image can arrive between visits. Keep earlier experiments in place.
    if (nodes.length) {
        const right = nodes.reduce((edge, item) => Math.max(edge, item.position.x + item.width), 0);
        node.position.x = right + 48;
    }
    await applyBackendCanvasOperations(workspaceId, [{
        type: "add_node", id: node.id, nodeType: node.type, position: node.position, title: name,
        width: node.width, height: node.height, metadata: node.metadata,
    }], project.revision, undefined, undefined, { strictRevision: true });
    return node.id;
}

function LookCard({ assetId, lookId, name, character, session, url, sha }: {
    assetId: string; lookId: string; name: string; character: boolean; session: string; url?: string; sha?: string;
}) {
    const { t } = useTranslation();
    const { folder } = useStudioProjectSource();
    const host = useWorkbenchCanvas();
    const [workspace, setWorkspace] = useState<RefinementWorkspace>();
    const [images, setImages] = useState<RefinementCandidate[]>();
    const [confirmation, setConfirmation] = useState<{ candidate?: RefinementCandidate; operationId: string }>();
    const [error, setError] = useState("");
    const [updated, setUpdated] = useState(false);
    const [busy, setBusy] = useState(false);
    const mounted = useRef(false);
    const opened = useRef(false);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const changed = !!workspace && workspace.currentSha256 !== sha;
    const blocked = busy || !!folder.error || folder.loading || !!folder.conflict;
    async function run(action: () => Promise<void>) {
        setBusy(true);
        setUpdated(false);
        setError("");
        try { await action(); }
        catch (e) { setError(e instanceof Error ? e.message : String(e)); }
        finally { setBusy(false); }
    }
    function open() {
        if (!host) return;
        void run(async () => {
            const next = await openRefinement(session, { assetId, lookId });
            if (next.assetId !== assetId || next.lookId !== lookId || !next.workspaceId) throw Error(t("refinement.invalid"));
            if (next.currentSha256 !== sha) { await folder.refresh(); throw Error(t("refinement.changed")); }
            const nodeId = await prepareWorkspace(next, name, t("refinement.invalid"));
            if (!mounted.current) return;
            setWorkspace(next);
            setImages(undefined);
            opened.current = true;
            host.openCanvas({ projectId: next.workspaceId, nodeId });
        });
    }
    function refresh() {
        if (!workspace) return;
        void run(async () => {
            const response = await refinementCandidates(session, { assetId, lookId, workspaceId: workspace.workspaceId });
            setImages(response.candidates);
        });
    }
    useEffect(() => {
        if (!host?.visible && opened.current && workspace) {
            opened.current = false;
            refresh();
        }
    }, [host?.visible, workspace]);
    function confirm() {
        if (!workspace || !confirmation || blocked || changed) return;
        void run(async () => {
            const { candidate, operationId } = confirmation;
            const change = { assetId, lookId, workspaceId: workspace.workspaceId, expectedSha256: workspace.currentSha256, operationId };
            const next = candidate ? await adoptRefinement(session, change, candidate) : await restoreRefinement(session, change);
            if (next.workspaceId !== workspace.workspaceId || next.assetId !== assetId || next.lookId !== lookId) throw Error(t("refinement.invalid"));
            setWorkspace(next);
            setConfirmation(undefined);
            await folder.refresh();
            setUpdated(true);
        });
    }
    const candidates = images?.filter(image => image.sha256 !== workspace?.currentSha256);
    return <article data-refinement-asset={assetId} data-look-id={lookId} className="rounded-xl border border-border bg-card p-3">
        <h3 className="mb-2 break-words text-sm font-medium">{name}</h3>
        {url ? <Image src={url} alt={name} height={160} width="100%" className="object-contain" /> : t("refinement.missing")}
        {character && <div className="mt-3 flex flex-wrap gap-2">
            <Button type="primary" disabled={blocked || !host || !url} onClick={open}>{t("refinement.open")}</Button>
            {workspace && <Button disabled={blocked || changed} onClick={refresh}>{t("refinement.refresh")}</Button>}
            {workspace?.canRestore && <Button disabled={blocked || changed} onClick={() => setConfirmation({ operationId: crypto.randomUUID() })}>{t("refinement.restore")}</Button>}
        </div>}
        {updated && !changed && <p role="status" className="mt-2 text-sm">{t("refinement.updated")}</p>}
        {candidates && !candidates.length && <p className="mt-2 text-xs text-muted-foreground">{t("refinement.none")}</p>}
        {candidates?.map(candidate => <div key={JSON.stringify([candidate.nodeId, candidate.storageKey])} className="mt-3 flex flex-wrap items-center gap-2">
            <Image width={80} height={80} className="object-contain" src={backendMediaUrl(candidate.storageKey)} alt={candidate.title} />
            <Button disabled={blocked || changed} onClick={() => setConfirmation({ candidate, operationId: crypto.randomUUID() })}>{t("refinement.adopt")}</Button>
        </div>)}
        {!confirmation && (error || (changed && !busy)) && <p role="alert" className="mt-2 text-sm text-destructive">{error || t("refinement.changed")}</p>}
        <Modal open={!!confirmation} title={t("refinement.question", { name })} onOk={confirm}
            okText={t(confirmation?.candidate ? "refinement.confirmAdopt" : "refinement.confirmRestore")}
            okButtonProps={{ disabled: blocked || changed }} confirmLoading={busy} cancelText={t("refinement.cancel")}
            onCancel={() => { if (!busy) setConfirmation(undefined); }}>
            {confirmation?.candidate && <Image height={200} src={backendMediaUrl(confirmation.candidate.storageKey)} alt={name} />}
            {(error || changed) && <p role="alert" className="text-destructive">{error || t("refinement.changed")}</p>}
        </Modal>
    </article>;
}
