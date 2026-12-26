import { useState } from "react";
import { App, Input, Modal } from "antd";
import { useTranslation } from "react-i18next";
import { nanoid } from "nanoid";
import type { AudioAsset } from "@/stores/use-asset-store";
import type { StudioVoiceProfile } from "./studio-settings-store";

const fieldClass = "min-h-9 w-full rounded-lg border border-border bg-background px-2";
const actionClass = "rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-40";
const blank = (): StudioVoiceProfile => ({ id: "", name: "", description: "", sampleRef: "" });

export function StudioVoiceLibrary({ profiles, audioAssets, onChange, currentSample, currentName, currentDescription, disabled }: {
    profiles: StudioVoiceProfile[];
    audioAssets: AudioAsset[];
    onChange: (update: (profiles: StudioVoiceProfile[]) => StudioVoiceProfile[]) => void;
    currentSample: string;
    currentName: string;
    currentDescription: string;
    disabled: boolean;
}) {
    const { t } = useTranslation();
    const { message, modal } = App.useApp();
    const [open, setOpen] = useState(false);
    const [draft, setDraft] = useState<StudioVoiceProfile | null>(null);
    const close = () => { setOpen(false); setDraft(null); };
    const update = (apply: (items: StudioVoiceProfile[]) => StudioVoiceProfile[]) => {
        try {
            onChange(apply);
            message.success(t("studioVoice.saved"));
            setDraft(null);
        } catch {
            message.error(t("studioVoice.saveFailed"));
        }
    };
    const save = () => {
        if (!draft?.name.trim() || !draft.sampleRef.trim()) return;
        const profile = { ...draft, id: draft.id || `vp-${nanoid()}`, name: draft.name.trim(), description: draft.description.trim() };
        update(items => draft.id ? items.map(item => item.id === profile.id ? profile : item) : [...items, profile]);
    };
    const samples = new Map(audioAssets.filter(asset => asset.data.storageKey).map(asset => [asset.data.storageKey!, asset.title]));
    if (currentSample && !samples.has(currentSample)) samples.set(currentSample, t("studioVoice.currentAudio"));
    if (draft?.sampleRef && !samples.has(draft.sampleRef)) samples.set(draft.sampleRef, t("studioVoice.existing"));
    return <>
        {currentSample ? <button type="button" className={actionClass} disabled={disabled} onClick={() => {
            setDraft({ ...blank(), sampleRef: currentSample, name: currentName, description: currentDescription });
            setOpen(true);
        }}>{t("studioVoice.saveAs")}</button> : null}
        <button type="button" className={actionClass} disabled={disabled} onClick={() => setOpen(true)}>{t("studioVoice.manage")}</button>
        <Modal open={open} title={t("studioVoice.manage")} onCancel={close} footer={null}>
            <p className="mb-3 text-sm text-muted-foreground">{t("studioVoice.presetHint")}</p>
            {profiles.length ? <ul className="mb-3 divide-y divide-border">
                {profiles.map(profile => <li key={profile.id} className="flex items-center gap-1 py-2">
                    <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{profile.name || t("studioVoice.untitled")}</div>
                        {profile.description ? <div className="truncate text-xs text-muted-foreground">{profile.description}</div> : null}
                    </div>
                    <button type="button" className={actionClass} onClick={() => setDraft(profile)}>{t("studioVoice.edit")}</button>
                    <button type="button" className={actionClass} onClick={() => modal.confirm({
                        title: t("studioVoice.removeTitle", { name: profile.name || t("studioVoice.untitled") }),
                        content: t("studioVoice.presetHint"),
                        okText: t("studioVoice.remove"), cancelText: t("studioVoice.cancel"), autoFocusButton: "cancel",
                        onOk: () => update(items => items.filter(item => item.id !== profile.id)),
                    })}>{t("studioVoice.remove")}</button>
                </li>)}
            </ul> : <p className="mb-3 text-sm text-muted-foreground">{t("studioVoice.empty")}</p>}
            {draft ? <div className="grid gap-2 rounded-lg border border-border p-3">
                <label>{t("studioVoice.name")}<Input value={draft.name}
                    onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
                <label>{t("studioVoice.description")}<Input value={draft.description}
                    onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
                <label>{t("studioVoice.sample")}<select value={draft.sampleRef} className={fieldClass}
                    onChange={e => setDraft({ ...draft, sampleRef: e.target.value })}>
                    <option value="">{t("studioVoice.pick")}</option>
                    {[...samples].map(([key, title]) => <option key={key} value={key}>{title}</option>)}
                </select></label>
                <div className="flex justify-end gap-2">
                    <button type="button" className={actionClass} onClick={() => setDraft(null)}>{t("studioVoice.cancel")}</button>
                    <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-40"
                        disabled={!draft.name.trim() || !draft.sampleRef.trim()} onClick={save}>{t("studioVoice.save")}</button>
                </div>
            </div> : <button type="button" className={actionClass} disabled={!samples.size}
                onClick={() => setDraft(blank())}>{t("studioVoice.add")}</button>}
            {!samples.size && !draft ? <p className="mt-2 text-xs text-muted-foreground">{t("studioVoice.noAudio")}</p> : null}
        </Modal>
    </>;
}
