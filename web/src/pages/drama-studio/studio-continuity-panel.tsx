import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { Alert, App, Button, Select } from "antd";
import { nanoid } from "nanoid";
import { useTranslation } from "react-i18next";
import { isSubjectPromptAssembly } from "@basketikun/canvas-agent/drama/production-contract";
import { subjectShotWindows } from "@basketikun/canvas-agent/drama/subject-assembly";
import { BackendApiError, checkProductionContinuity, editEpisodeProduction, fetchProductionContinuity, type EpisodeProduction, type ProductionContinuity } from "@/services/backend-api";
import { ContinuityPanel } from "@/pages/drama/continuity-panel";
import { records } from "@/pages/drama/director-display";
import { ProductionPageHeading } from "@/pages/drama/production-page-heading";
import { launchPlanningDirector } from "@/pages/drama/planning-director-launch";
import { useStudioProjectSource } from "./studio-project-source";
import { useBackendStore } from "@/stores/use-backend-store";
import { studioProductionQuery } from "./studio-queries";
import { continuityLedgerChanges, studioContinuityShot } from "./studio-continuity-ledger";

type Row = Record<string, any>;
type Props = {
    episode: { id: string; dramaId?: string; no?: number; title?: string };
    dramaName?: string;
    production: EpisodeProduction;
    onChanged?: () => void | Promise<void>;
    onLocate?: (kind: string, id: string) => void;
};

/**
 * 新版制作台的连续性账本页签：直接读取当前分集制作稿与连续性报告，
 * 写入走 production_edit 的同一结构化事务；不再挂载旧制作台编辑器。
 */
export function StudioContinuityPanel({ episode, dramaName, production, onChanged, onLocate }: Props) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const studioSourceState = useStudioProjectSource();
    const episodeId = episode.id;
    const [query] = useSearchParams();
    const queryClient = useQueryClient();
    const backendUrl = useBackendStore(state => state.url);
    const focusShotId = production.episodeId === episodeId ? studioContinuityShot(query, episodeId, episode.dramaId) : undefined;
    const [conflict, setConflict] = useState<{ revision: number; attempted: Row }>();
    const [editorEpoch, setEditorEpoch] = useState(0);
    const [report, setReport] = useState<ProductionContinuity>();
    const [snapshot, setSnapshot] = useState<"draft" | "published">("draft");
    const [snapshotLoading, setSnapshotLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const [draftValue, setDraftValue] = useState<string>();
    const readSeq = useRef(0);
    const revisionRef = useRef(production.revision);
    revisionRef.current = production.revision;

    const fail = useCallback((error: unknown) => {
        message.error(error instanceof Error ? error.message : String(error));
    }, [message]);

    const loadReport = useCallback(async (nextSnapshot: "draft" | "published") => {
        if (studioSourceState.kind === "folder") { setReport(undefined); setSnapshotLoading(false); return; }
        const seq = ++readSeq.current;
        setSnapshotLoading(true);
        try {
            const { continuity } = await fetchProductionContinuity(episodeId, { snapshot: nextSnapshot });
            if (seq === readSeq.current) setReport(continuity);
        } catch (error) {
            if (seq === readSeq.current) fail(error);
        } finally {
            if (seq === readSeq.current) setSnapshotLoading(false);
        }
    }, [episodeId, fail, studioSourceState.kind]);

    useEffect(() => {
        setDraftValue(undefined);
        void loadReport(snapshot);
    }, [episodeId, snapshot, production.revision, loadReport]);

    useEffect(() => () => { readSeq.current += 1; }, [episodeId]);

    const edit = async (ops: any[], attempted?: Row): Promise<boolean> => {
        if (studioSourceState.kind === "folder") { message.warning("文件工程连续性账本写入请通过正式文件入口或命令行，不会写入数据库"); return false; }
        if (busy || conflict) return false;
        setBusy(true);
        try {
            await editEpisodeProduction(episodeId, revisionRef.current, ops, nanoid());
            setDraftValue(undefined);
            await loadReport(snapshot);
            await onChanged?.();
            return true;
        } catch (error) {
            const remote = error instanceof BackendApiError && error.status === 409 && error.details.code === "REVISION_CONFLICT"
                ? error.details.current as EpisodeProduction | undefined : undefined;
            if (attempted && remote?.episodeId === episodeId && remote.draft?.director && typeof remote.revision === "number") {
                // A rejected write is not a new baseline. Preserve what was submitted; never retry it automatically.
                setConflict({ revision: remote.revision, attempted });
                // Refresh only the edited record using the authoritative 409 response. A broad Studio refresh
                // temporarily remounts the workspace when another resource is pending and loses recovery state.
                queryClient.setQueryData(studioProductionQuery([backendUrl, episode.dramaId ?? null], episodeId).queryKey,
                    previous => previous && previous.revision > remote.revision ? previous : remote);
            } else fail(error);
            return false;
        } finally {
            setBusy(false);
        }
    };

    const saveContinuity = async (ledger: Row) => {
        const director = production.draft.director;
        const currentLedger = director?.source.ledger as Row | undefined;
        if (!director || currentLedger?.contract_version !== 2) {
            fail(new Error(t("director.workspace.unsupportedProductionFormat")));
            return false;
        }
        const changes = continuityLedgerChanges(currentLedger, ledger);
        return changes.length ? edit([{ type: "edit_director_continuity", changes }], ledger) : true;
    };

    const checkContinuity = async () => {
        if (studioSourceState.kind === "folder") { message.warning("文件工程连续性检查请通过 canvas project doctor / refs audit，不会写入数据库"); return; }
        if (busy || snapshotLoading) return;
        setBusy(true);
        try {
            await checkProductionContinuity(episodeId, { expectedRevision: revisionRef.current, operationId: nanoid(), snapshot });
            await loadReport(snapshot);
        } catch (error) {
            fail(error);
        } finally {
            setBusy(false);
        }
    };

    const askDirector = (scope: { workspace: "continuity"; targetId?: string; workId?: string; instruction: string; autoSend?: boolean }) => {
        const where = `剧目「${dramaName || episode.dramaId || ""}」（dramaId=${episode.dramaId || ""}）第 ${episode.no ?? ""} 集「${episode.title || ""}」（episodeId=${episodeId}）`;
        const focus = `${where}${scope.targetId ? ` 目标 ${scope.targetId}` : ""}：${scope.instruction}`;
        const text = `【连续性账本】${focus}\n请先用 production_get_source 读取当前正式源稿与连续性账本，核对后只在当前源稿上用结构化操作修复该问题（如 edit_director_continuity），保存并回读确认；不要生成媒体或发布。`;
        const result = launchPlanningDirector(text);
        if (result === "offline") message.warning(t("director.workspace.agentDisconnected"));
        else if (result === "busy") message.warning(t("director.workspace.agentBusy"));
    };

    const director = production.draft?.director;
    const continuitySource = report?.snapshot === "published" ? production.published?.director : director;
    const source = continuitySource?.source as Row | undefined;
    const continuityWindows = useMemo(() => subjectShotWindows(source || {}), [source]);
    const continuityShots = useMemo(() => records(source?.shots || director?.source.shots || []).map(shot => {
        const window = continuityWindows.get(String(shot.id));
        return window ? { ...shot, start_frame: window.startFrame, end_frame: window.endFrame } : shot;
    }), [source, director?.source.shots, continuityWindows]);
    const editable = report?.snapshot !== "published" && !production.archivedAt;
    const snapshotSelect = <Select
        aria-label={t("director.workspace.continuity.snapshot")}
        disabled={busy || Boolean(conflict)}
        value={report?.snapshot || snapshot}
        options={[{ value: "draft", label: t("director.workspace.continuity.snapshotDraft") }, { value: "published", label: t("director.workspace.continuity.snapshotPublished") }]}
        onChange={(value: "draft" | "published") => setSnapshot(value)}
    />;

    if (report?.snapshot === "published" && !continuitySource) {
        return <div className="studio-continuity-slot"><div className="studio-continuity-content">
            <section className="space-y-3" data-director-panel="continuity" data-continuity-empty-published>
                <ProductionPageHeading titleAlreadyVisible title={t("director.workspace.tab.continuity")} actions={snapshotSelect} />
                <Alert type="info" showIcon message={t("director.workspace.continuity.subjectTimeline.noPublishedSource")} />
                {snapshotLoading && <p role="status">{t("director.workspace.continuity.subjectTimeline.snapshotLoading")}</p>}
            </section>
        </div></div>;
    }

    return <div className="studio-continuity-slot"><div className="studio-continuity-content">
        <section className="space-y-4" data-director-panel="continuity">
            {production.publishedFormatStatus === "legacy-maintenance-required" && <Alert type="info" showIcon message={t("director.generation.publishedLegacyHidden")} />}
            {production.archivedAt && <Alert type="info" showIcon message={t("drama.production.archivedNotice")} />}
            {conflict && <div data-production-recovery-notice><Alert type="warning" showIcon
                title={t("director.workspace.continuity.sourceConflict")}
                description={<>
                    <details><summary>{t("director.atomic.reviewDraft")}</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap">{JSON.stringify(conflict.attempted, null, 2)}</pre></details>
                    {production.revision >= conflict.revision ? <>
                        <details><summary>{t("director.atomic.reviewCurrentSource")}</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap">{JSON.stringify(source?.ledger, null, 2)}</pre></details>
                        <Button size="small" onClick={() => { setDraftValue(undefined); setEditorEpoch(value => value + 1); setConflict(undefined); }}>
                            {t("director.atomic.discardConflictedDraft")}
                        </Button>
                    </> : <Button size="small" onClick={() => { void onChanged?.(); }}>{t("productionCanvas.directoryRetry")}</Button>}
                </>}
            /></div>}
            <ContinuityPanel
                focusShotId={focusShotId}
                titleAlreadyVisible
                key={`${episodeId}:${report?.snapshot || "draft"}:${editorEpoch}`}
                locations={records(source?.scene_registry)}
                ledger={source?.ledger as Record<string, unknown> | undefined}
                sourceHash={String(continuitySource?.sourceHash || "")}
                editable={editable}
                draftValue={report?.snapshot !== "published" ? draftValue : undefined}
                onDraftChange={report?.snapshot !== "published" ? setDraftValue : undefined}
                source={source}
                subjectAssembly={isSubjectPromptAssembly(source || {})}
                workId={String((continuitySource?.workflow as Row | undefined)?.currentWork?.workId || "") || undefined}
                scenes={records(source?.script_scenes)}
                shots={continuityShots}
                segments={records(source?.segments)}
                boundaries={Array.isArray(continuitySource?.boundaries) ? continuitySource.boundaries as Row[] : []}
                characters={records(source?.character_registry)}
                assets={records(source?.asset_plan)}
                report={report}
                busy={busy || snapshotLoading || Boolean(conflict)}
                snapshotLoading={snapshotLoading}
                onSave={saveContinuity}
                onCheck={checkContinuity}
                onBoundary={value => { void edit([{ type: "set_director_boundary", boundary: value }]); }}
                onLocate={(kind, id) => onLocate?.(kind, id)}
                onAskDirector={askDirector}
                onSnapshot={setSnapshot}
            />
        </section>
    </div></div>;
}
