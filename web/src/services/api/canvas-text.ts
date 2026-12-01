import localforage from "localforage";
import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { BackendApiError, getBackendUrl, getCanvasCollaborationClient, getCanvasDraftSessionId, request } from "@/services/backend-api";
import { canvasTextKey, CollaborativeTextSession, textReceiptsForTarget, type CanvasTextTarget, type TextDraft } from "@/lib/canvas/collaborative-text-session";
import { canvasDraftPersistence } from "@/lib/canvas/canvas-draft-persistence";
import { CanvasTextTargetUnavailableError, evictDeletedCanvasTextSessions, flushCurrentCanvasTextSessions, hasCurrentCanvasTextTarget, type CanvasTextProjectSnapshot } from "./canvas-text-lifecycle";

type StoredDraft = TextDraft & { ownerId: string; backend: string; projectId: string; target: CanvasTextTarget; source: ReturnType<typeof getCanvasCollaborationClient> };
const outbox = localforage.createInstance({ name: "infinite-canvas-text-outbox" });
const sessions = new Map<string, { backend: string; projectId: string; target: CanvasTextTarget; session: CollaborativeTextSession }>();
const commitListeners = new Set<(event: unknown) => void>();
const eventListeners = new Set<(event: unknown) => void>();

/** Deleted targets receive a new document identity when restored, including through Undo. */
export function invalidateDeletedCanvasTextSessions(projectId: string, operations: Array<Record<string, unknown>>) {
    evictDeletedCanvasTextSessions(sessions, getBackendUrl(), projectId, operations);
}

export const onCanvasTextEvent = (listener: (event: unknown) => void) => { eventListeners.add(listener); return () => eventListeners.delete(listener); };
export function publishCanvasTextCommit(projectId: string, response: { revision: number; operations: unknown[]; project: Record<string, unknown> }) {
    receiveCanvasTextEvent({ type: "canvas.updated", entityId: projectId, revision: response.revision, payload: { operations: response.operations } });
    commitListeners.forEach((listener) => listener({ type: "canvas.updated", entityId: projectId, revision: response.revision, payload: response.project }));
}
let prepareDocument: () => Promise<void> = async () => {};
let currentProject: (projectId: string) => CanvasTextProjectSnapshot | undefined = () => undefined;
export const prepareCanvasTextWith = (prepare: () => Promise<void>, readProject: typeof currentProject = () => undefined) => { prepareDocument = prepare; currentProject = readProject; };
const targetExists = (projectId: string, target: CanvasTextTarget) => hasCurrentCanvasTextTarget(currentProject(projectId), target);

function pruneMissingCanvasTextSessions(projectId: string) {
    for (const [key, entry] of sessions) if (entry.backend === getBackendUrl() && entry.projectId === projectId && !targetExists(projectId, entry.target)) sessions.delete(key);
}
export const onCanvasTextCommit = (listener: (event: unknown) => void) => { commitListeners.add(listener); return () => commitListeners.delete(listener); };

export function getCanvasTextSession(projectId: string, target: CanvasTextTarget) {
    const backend = getBackendUrl();
    const ownerId = getCanvasDraftSessionId();
    const key = JSON.stringify([backend, projectId, canvasTextKey(target)]);
    const existing = sessions.get(key);
    if (existing && !existing.session.hasReplacedDocument()) return existing.session;
    if (existing) sessions.delete(key);
    const records = new Map<string, StoredDraft>();
    const source = getCanvasCollaborationClient();
    const path = `/canvas/projects/${encodeURIComponent(projectId)}`;
    const assertBackend = () => { if (getBackendUrl() !== backend) throw new Error("后台地址已切换，旧文本草稿仍保留在原后台名下"); };
    const assertTarget = () => { if (!targetExists(projectId, target)) throw new CanvasTextTargetUnavailableError(i18n.t("canvasRecovery.textTargetRemoved")); };
    const readState = async () => {
        assertBackend();
        await prepareDocument();
        assertTarget();
        return request<{ state: string; documentId: string }>("GET", `${path}/text?${new URLSearchParams(Object.entries(target).filter((entry): entry is [string, string] => typeof entry[1] === "string"))}`);
    };
    const session = new CollaborativeTextSession({
        nextId: nanoid,
        read: readState,
        load: async () => {
            await outbox.iterate<StoredDraft, void>((draft) => { if (draft.ownerId === ownerId && draft.backend === backend && draft.projectId === projectId && canvasTextKey(draft.target) === canvasTextKey(target)) records.set(draft.operationId, draft); });
            return [...records.values()];
        },
        save: (draft) => {
            const record = records.get(draft.operationId) || { ...draft, ownerId, backend, projectId, target, source };
            records.set(draft.operationId, record);
            return canvasDraftPersistence.save({ key: `text:${draft.operationId}`, label: "协作文本", projectId, record, write: () => outbox.setItem(draft.operationId, record) });
        },
        remove: async (draft) => {
            await canvasDraftPersistence.save({ key: `text:${draft.operationId}`, label: "清理已确认文本", projectId, record: null, write: () => outbox.removeItem(draft.operationId) });
            records.delete(draft.operationId);
        },
        send: async (draft) => {
            assertBackend();
            assertTarget();
            const record = records.get(draft.operationId);
            if (!record) throw new Error("协作文本草稿不存在");
            const response = await request<{ revision: number; operations: Array<Record<string, any>>; project: Record<string, unknown> }>("POST", `${path}/ops`, { operationId: draft.operationId, source: record.source, operations: [{ type: "text_update", target, documentId: draft.documentId, update: draft.update }] });
            // Backend 已在本事务回执里给出权威 Yjs 增量（db.applyCanvasTextOperation 的 textUpdate）。
            // 直接应用它，不再逐字回读整份文本状态：readState 会触发 prepareDocument→整图同步，
            // 把文本 outbox 与画布 outbox 串成一条串行链，连续输入时表现为画布卡住。
            const matching = textReceiptsForTarget(response.operations, target);
            if (matching.length) {
                for (const update of matching) session.receive(update);
            } else {
                // 旧后端不带增量回执时才回读；正常路径不会再为每次击键触发整图同步。
                session.receive(await readState());
            }
            commitListeners.forEach((listener) => listener({ type: "canvas.updated", entityId: projectId, revision: response.revision, payload: response.project }));
        },
        isPermanentError: (error) => error instanceof CanvasTextTargetUnavailableError || error instanceof BackendApiError && [400, 401, 403, 404, 409].includes(error.status),
    });
    sessions.set(key, { backend, projectId, target, session });
    void session.initialize().then(() => session.flush()).catch(() => {});
    return session;
}

export function receiveCanvasTextEvent(event: unknown) {
    eventListeners.forEach((listener) => listener(event));
    const value = event as { type?: string; entityId?: string; payload?: { operations?: Array<Record<string, any>> } | Record<string, any> };
    if (value?.type !== "canvas.updated" || !value.entityId) return;
    if (!value.payload || !Array.isArray(value.payload.operations)) {
        const project = value.payload as Record<string, any> | undefined;
        if (project?.id === value.entityId) for (const [key, entry] of sessions) {
            if (entry.backend !== getBackendUrl() || entry.projectId !== value.entityId) continue;
            const { target, session } = entry;
            const node = project.nodes?.find((item: Record<string, any>) => item.id === target.nodeId);
            const record = target.textItemId ? node?.metadata?.texts?.find((item: Record<string, any>) => item.id === target.textItemId) : target.segmentId ? node?.metadata?.segments?.find((item: Record<string, any>) => item.id === target.segmentId) : target.nodeId ? node?.metadata : project;
            if (!record) sessions.delete(key);
            else if (String(record[target.field] || "") !== session.text.toString()) void session.reconnect();
        }
        return;
    }
    invalidateDeletedCanvasTextSessions(value.entityId, value.payload.operations);
    for (const operation of value.payload.operations) for (const update of [...(operation.textUpdates || []), ...(operation.textUpdate ? [operation.textUpdate] : [])]) {
        const target = update.target as CanvasTextTarget | undefined;
        if (!target) continue;
        const key = JSON.stringify([getBackendUrl(), value.entityId, canvasTextKey(target)]);
        try { sessions.get(key)?.session.receive({ state: update.update, documentId: update.documentId }); } catch { /* session records the blocking state */ }
    }
    const refreshAllNodeSegments = new Set<string>();
    const refreshH3Prompts = new Set<string>();
    for (const operation of value.payload.operations) {
        if (operation.type === "update_node" && ["texts", "segments"].some((key) => Object.hasOwn(operation.metadata || {}, key) || (operation.metadataDelete || []).includes(key))) {
            refreshAllNodeSegments.add(String(operation.id || ""));
        } else if (operation.type === "update_h3_segment" && operation.patch && typeof operation.patch === "object" && Object.hasOwn(operation.patch, "prompt")) {
            // Production compilation uses this fine-grained op. Refresh the open
            // Yjs document too; metadata-only projection otherwise leaves an
            // already-mounted H3 editor displaying its stale collaborative text.
            refreshH3Prompts.add(JSON.stringify([String(operation.nodeId || ""), String(operation.segmentId || "")]));
        }
    }
    if (refreshAllNodeSegments.size || refreshH3Prompts.size) for (const entry of sessions.values()) {
        if (entry.backend !== getBackendUrl() || entry.projectId !== value.entityId || entry.target.field !== "prompt" || !entry.target.segmentId) continue;
        const targetKey = JSON.stringify([entry.target.nodeId || "", entry.target.segmentId]);
        if (refreshAllNodeSegments.has(String(entry.target.nodeId || "")) || refreshH3Prompts.has(targetKey)) void entry.session.reconnect();
    }
}

export async function reconnectCanvasTexts(projectId: string) {
    pruneMissingCanvasTextSessions(projectId);
    await Promise.all([...sessions.values()].filter((entry) => entry.backend === getBackendUrl() && entry.projectId === projectId).map(({ session }) => session.reconnect()));
}

export async function replaceCanvasText(projectId: string, target: CanvasTextTarget, documentId: string, expectedText: string, text: string) {
    const session = getCanvasTextSession(projectId, target);
    await session.flush();
    if (session.getDocumentId() !== documentId || session.text.toString() !== expectedText) return false;
    try {
        const response = await request<{ operations: Array<Record<string, any>>; revision: number; project: Record<string, unknown> }>("POST", `/canvas/projects/${encodeURIComponent(projectId)}/ops`, { operationId: nanoid(), source: getCanvasCollaborationClient(), operations: [{ type: "text_replace", target, documentId, expectedText, text }] });
        for (const operation of response.operations) if (operation.textUpdate) session.receive({ state: operation.textUpdate.update, documentId: operation.textUpdate.documentId });
        commitListeners.forEach((listener) => listener({ type: "canvas.updated", entityId: projectId, revision: response.revision, payload: response.project }));
        return true;
    } catch (error) { if (error instanceof BackendApiError && error.status === 409) return false; throw error; }
}

export async function flushCanvasTexts(projectId: string) {
    pruneMissingCanvasTextSessions(projectId);
    const targets = new Map<string, CanvasTextTarget>();
    await outbox.iterate<StoredDraft, void>((draft) => { if (draft.ownerId === getCanvasDraftSessionId() && draft.backend === getBackendUrl() && draft.projectId === projectId && targetExists(projectId, draft.target)) targets.set(canvasTextKey(draft.target), draft.target); });
    targets.forEach((target) => getCanvasTextSession(projectId, target));
    await flushCurrentCanvasTextSessions([...sessions.values()].filter((entry) => entry.backend === getBackendUrl() && entry.projectId === projectId).map((entry) => entry.session));
}

if (typeof window !== "undefined") window.addEventListener("canvas-storage-recovered", () => { for (const entry of sessions.values()) if (entry.backend === getBackendUrl() && entry.session.getSnapshot().pending) void entry.session.flush().catch(() => {}); });
