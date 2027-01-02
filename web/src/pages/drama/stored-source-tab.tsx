import { Alert, App, Button, Input, Select, Spin } from "antd";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchDramaSourceChapters, patchChapter, type DramaSourceChapter } from "@/services/backend-api";

export function StoredSourceTab({ dramaId, fallback, onBatchCreate, batchCreating }: {
    dramaId: string;
    fallback: ReactNode;
    onBatchCreate?: () => void;
    batchCreating?: boolean;
}) {
    const { message } = App.useApp();
    const [chapters, setChapters] = useState<DramaSourceChapter[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [reload, setReload] = useState(0);
    const [selectedId, setSelectedId] = useState("");
    const [draft, setDraft] = useState<{ title: string; body: string } | null>(null);
    const [saving, setSaving] = useState(false);
    useEffect(() => {
        let active = true;
        setFailed(false);
        void fetchDramaSourceChapters(dramaId).then(result => {
            if (!active) return;
            if (!Array.isArray(result.chapters)) throw new Error("服务器未返回原著章节");
            setChapters(result.chapters);
        }).catch(() => { if (active) setFailed(true); });
        return () => { active = false; };
    }, [dramaId, reload]);
    const chapter = chapters?.find(row => row.id === selectedId) ?? chapters?.[0];
    const selectChapter = useCallback((id: string) => {
        setSelectedId(id);
        setDraft(null);
    }, []);
    const dirty = Boolean(draft && chapter && (draft.title !== chapter.title || draft.body !== chapter.body));
    const save = async () => {
        if (!draft || !chapter || !dirty || !draft.title.trim() || !draft.body.trim() || saving) return;
        setSaving(true);
        try {
            const result = await patchChapter(chapter.id, { ...draft, expectedRevision: chapter.revision });
            if (!result.chapter) throw new Error("服务器未返回保存后的章节");
            setChapters(rows => rows?.map(row => row.id === chapter.id ? result.chapter : row) ?? null);
            setDraft(null);
            message.success("已保存本章原文");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "无法保存本章原文");
        } finally { setSaving(false); }
    };
    if (failed) return <Alert type="error" showIcon message="无法读取原著章节" action={<Button size="small" onClick={() => setReload(n => n + 1)}>重试</Button>} />;
    if (!chapters) return <div className="p-4"><Spin aria-label="读取原著章节" /></div>;
    if (!chapter) return fallback;
    const value = draft ?? chapter;
    return <div className="space-y-3 pt-2" data-planning-section="source">
        <div className="flex flex-wrap items-center gap-2">
            <Select aria-label="原著章节" value={chapter.id} disabled={dirty || saving} className="min-w-48" onChange={selectChapter}
                options={chapters.map(row => ({ value: row.id, label: `第 ${row.chapterIndex} 章 · ${row.title}` }))} />
            {onBatchCreate ? <Button onClick={onBatchCreate} loading={batchCreating} disabled={dirty || saving}>按原文批量建集</Button> : null}
        </div>
        <Input aria-label="章节标题" value={value.title} disabled={saving} onChange={event => setDraft({ title: event.target.value, body: value.body })} />
        <Input.TextArea aria-label="章节正文" value={value.body} disabled={saving} autoSize={{ minRows: 8, maxRows: 20 }}
            onChange={event => setDraft({ title: value.title, body: event.target.value })} />
        <div className="flex justify-end gap-2">
            {dirty ? <Button disabled={saving} onClick={() => setDraft(null)}>放弃本章修改</Button> : null}
            <Button type="primary" loading={saving} disabled={!dirty || !value.title.trim() || !value.body.trim()} onClick={() => void save()}>保存本章原文</Button>
        </div>
    </div>;
}
