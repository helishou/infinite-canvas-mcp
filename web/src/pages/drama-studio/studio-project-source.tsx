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
    refresh: async () => {}, saveFile: async () => { throw new Error("Folder source is not active"); },
    clearConflict: () => {}, mediaUrl: () => undefined, sourceFile: () => undefined,
};

const StudioProjectContext = createContext<SourceValue>({ kind: "database", folder: noopFolder });

export function StudioProjectProvider({ kind, directory, children }: { kind: StudioSourceKind; directory?: string; children: ReactNode }) {
    const [snapshot, setSnapshot] = useState<FolderSnapshot | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [conflict, setConflict] = useState<FolderConflict | null>(null);
    const latest = useRef<FolderSnapshot | null>(null);
    const busy = useRef(false);

    const open = useCallback(async (dir: string) => {
        const clean = dir.trim();
        if (!clean) throw new Error("请填写文件工程目录");
        busy.current = true; setLoading(true); setError(""); setConflict(null);
        try {
            const next = await openFolder(clean);
            latest.current = next; setSnapshot(next);
            return next;
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            throw e;
        } finally { busy.current = false; setLoading(false); }
    }, []);

    const refresh = useCallback(async () => {
        const current = latest.current;
        if (!current || busy.current) return;
        try {
            const next = await refreshFolder(current.sessionId, current.revision);
            if ("unchanged" in next) return;
            latest.current = next; setSnapshot(next); setError("");
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    }, []);

    const saveFile = useCallback(async (draft: FolderDraft) => {
        const current = latest.current;
        if (!current) throw new Error("文件工程尚未打开");
        const next = await saveFolder(current.sessionId, draft);
        latest.current = next; setSnapshot(next); setError("");
        return next;
    }, []);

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
        directory: snapshot?.directory ?? directory ?? "",
        snapshot, loading, error, conflict, open, refresh, saveFile,
        clearConflict: () => setConflict(null),
        mediaUrl: (file: string) => snapshot ? folderMedia(snapshot, file) : undefined,
        sourceFile: (file: string) => snapshot?.files.find(row => row.file === file)?.text,
    }), [snapshot, directory, loading, error, conflict, open, refresh, saveFile]);

    return <StudioProjectContext.Provider value={{ kind, folder }}>{children}</StudioProjectContext.Provider>;
}

export function useStudioProjectSource() {
    return useContext(StudioProjectContext);
}
