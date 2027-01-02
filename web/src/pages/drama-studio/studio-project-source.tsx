import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openFolder, refreshFolder, saveFolder, folderMedia, type FolderSnapshot, type FolderDraft, type FolderConflict } from "@/services/folder-project-api";

export type StudioSourceKind = "database" | "folder";

export type StudioFolderState = {
    directory: string;
    snapshot: FolderSnapshot | null;
    loading: boolean;
    error: string;
    conflict: FolderConflict | null;
    open: (directory: string) => Promise<FolderSnapshot>;
    refresh: () => Promise<void>;
    acceptSnapshot: (snapshot: FolderSnapshot) => void;
    saveFile: (draft: FolderDraft) => Promise<FolderSnapshot>;
    clearConflict: () => void;
    mediaUrl: (file: string) => string | undefined;
    sourceFile: (file: string) => string | undefined;
};

type SourceValue = {
    kind: StudioSourceKind;
    folder: StudioFolderState;
};

const noopFolder: StudioFolderState = {
    directory: "", snapshot: null, loading: false, error: "", conflict: null,
    open: async () => { throw new Error("Folder source is not active"); },
    refresh: async () => {}, acceptSnapshot: () => {}, saveFile: async () => { throw new Error("Folder source is not active"); },
    clearConflict: () => {}, mediaUrl: () => undefined, sourceFile: () => undefined,
};

export type RecentFolderProject = { directory: string; title: string };
const RECENT_KEY = "studio-project-source:recent";
const MAX_RECENT = 6;

export function recentFolderProjects(): RecentFolderProject[] {
    try {
        const rows = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
        if (!Array.isArray(rows)) return [];
        return rows.filter((row): row is RecentFolderProject =>
            row && typeof row.directory === "string" && row.directory.length > 0 && typeof row.title === "string").slice(0, MAX_RECENT);
    } catch { return []; }
}
function rememberFolderProject(directory: string, title: string) {
    try {
        const next = [{ directory, title }, ...recentFolderProjects().filter(row => row.directory !== directory)].slice(0, MAX_RECENT);
        localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch { /* localStorage unavailable: recent list is optional */ }
}
export function forgetFolderProject(directory: string) {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recentFolderProjects().filter(row => row.directory !== directory))); }
    catch { /* localStorage unavailable */ }
}

const StudioProjectContext = createContext<SourceValue>({ kind: "database", folder: noopFolder });

export function StudioProjectProvider({ kind, directory, children }: { kind: StudioSourceKind; directory?: string; children: ReactNode }) {
    const [snapshot, setSnapshot] = useState<FolderSnapshot | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [conflict, setConflict] = useState<FolderConflict | null>(null);
    const latest = useRef<FolderSnapshot | null>(null);
    const busy = useRef(false);
    const generation = useRef(0);
    const acceptSnapshot = useCallback((next: FolderSnapshot) => {
        const current = latest.current;
        if (!current || current.sessionId !== next.sessionId || current.directory !== next.directory || current.project.id !== next.project.id) throw Error("Folder identity changed");
        generation.current++; latest.current = next; setSnapshot(next); setError("");
    }, []);

    const open = useCallback(async (dir: string) => {
        const clean = dir.trim();
        if (!clean) throw new Error("请填写文件工程目录");
        const epoch = ++generation.current;
        busy.current = true; setLoading(true); setError(""); setConflict(null);
        // A new directory must never inherit the previous project's writable snapshot.
        if (latest.current?.directory !== clean) { latest.current = null; setSnapshot(null); }
        try {
            const next = await openFolder(clean);
            if (epoch !== generation.current) return next;
            latest.current = next; setSnapshot(next);
            rememberFolderProject(next.directory, next.project.title);
            return next;
        } catch (e) {
            if (epoch === generation.current) { forgetFolderProject(clean); setError(e instanceof Error ? e.message : String(e)); }
            throw e;
        } finally { if (epoch === generation.current) { busy.current = false; setLoading(false); } }
    }, []);

    const refresh = useCallback(async () => {
        const current = latest.current;
        if (!current || busy.current) return;
        const epoch = generation.current;
        try {
            const next = await refreshFolder(current.sessionId, current.revision);
            if ("unchanged" in next || busy.current || epoch !== generation.current || latest.current !== current) return;
            latest.current = next; setSnapshot(next); setError("");
            rememberFolderProject(next.directory, next.project.title);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    }, []);

    const saveFile = useCallback(async (draft: FolderDraft) => {
        const current = latest.current;
        if (!current) throw new Error("文件工程尚未打开");
        if (busy.current) throw Error("Folder is busy");
        const epoch = ++generation.current; busy.current = true;
        try {
            const next = await saveFolder(current.sessionId, draft);
            if (epoch !== generation.current || latest.current !== current) throw Error("Folder changed during save; refresh to verify receipt");
            acceptSnapshot(next);
            return next;
        } finally { if (latest.current?.sessionId === current.sessionId) busy.current = false; }
    }, [acceptSnapshot]);

    useEffect(() => {
        if (kind !== "folder" || !directory || latest.current?.directory === directory) return;
        void open(directory).catch(() => {});
    }, [kind, directory, open]);

    useEffect(() => {
        if (kind !== "folder" || !snapshot) return;
        const timer = window.setInterval(() => { void refresh(); }, 3_000);
        const focus = () => { void refresh(); };
        window.addEventListener("focus", focus);
        return () => { window.clearInterval(timer); window.removeEventListener("focus", focus); };
    }, [kind, snapshot?.sessionId, snapshot?.revision, refresh]);

    const folder = useMemo<StudioFolderState>(() => ({
        directory: directory ?? snapshot?.directory ?? "",
        snapshot, loading, error, conflict, open, refresh, saveFile, acceptSnapshot,
        clearConflict: () => setConflict(null),
        mediaUrl: (file: string) => snapshot ? folderMedia(snapshot, file) : undefined,
        sourceFile: (file: string) => snapshot?.files.find(row => row.file === file)?.text,
    }), [snapshot, directory, loading, error, conflict, open, refresh, saveFile, acceptSnapshot]);

    return <StudioProjectContext.Provider value={{ kind, folder }}>{children}</StudioProjectContext.Provider>;
}

export function useStudioProjectSource() {
    return useContext(StudioProjectContext);
}
