import { useRef, useState } from "react";
import { Button, Modal } from "antd";
import { useTranslation } from "react-i18next";
import { backendThumbUrl } from "@/services/backend-api";
import type { StudioSourceRecovery } from "./studio-shared-source-recovery";

/** Mounted only for a live, scoped operation, never reconstructed from a task log. */
export function StudioSharedSourcePicker({ issue, finish }: { issue: StudioSourceRecovery; finish: (applied: boolean) => void }) {
    const { t } = useTranslation();
    const [options, setOptions] = useState(issue.options);
    const [key, setKey] = useState("");
    const [busy, setBusy] = useState(false);
    const inFlight = useRef(false);
    const [error, setError] = useState("");
    const [uncertain, setUncertain] = useState(false);
    const [needsRefresh, setNeedsRefresh] = useState(false);
    const c = options.candidates.find(row => row.key === key && row.selectable);
    const apply = async () => {
        if (inFlight.current || !c && !(key === "independent" && options.allowIndependent)) return;
        inFlight.current = true; setBusy(true); setError("");
        try {
            await issue.apply(c ? { candidate: c } : { independent: true });
            finish(true);
        } catch (e) {
            const unknown = Boolean(e && typeof e === "object" && "unverified" in e);
            setUncertain(unknown); setNeedsRefresh(!unknown);
            setError(e instanceof Error ? e.message : String(e));
        } finally { inFlight.current = false; setBusy(false); }
    };
    const refresh = async () => {
        if (inFlight.current || uncertain) return;
        inFlight.current = true; setBusy(true);
        try {
            setOptions(await issue.refresh()); setKey(""); setError(""); setNeedsRefresh(false);
        } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
        finally { inFlight.current = false; setBusy(false); }
    };
    const [open, setOpen] = useState(true);
    return <>{!open && <button type="button" onClick={() => setOpen(true)} className="mx-3 my-1 self-start rounded border border-border px-3 py-1 text-sm text-primary">
        {t("studioSource.resume", {name:issue.name})}</button>}
        <Modal open={open} title={t("studioSource.title", { name: issue.name })} onCancel={() => !busy && setOpen(false)}
        maskClosable={false} closable={!busy} keyboard={!busy} width={560}
        footer={<div className="flex flex-wrap justify-end gap-2"><Button onClick={() => finish(false)} disabled={busy}>{t("studioSource.skip")}</Button>
            {error && !uncertain && <Button disabled={busy} onClick={() => void refresh()}>{t("studioSource.refresh")}</Button>}
            <Button type="primary" loading={busy} disabled={needsRefresh || !c && !(key === "independent" && options.allowIndependent)} onClick={() => void apply()}>
                {t(uncertain ? "studioSource.verify" : "studioSource.apply")}</Button></div>}>
        <p className="mb-3 text-sm text-muted-foreground">{t("studioSource.help")}</p>
        <div role="radiogroup" aria-label={t("studioSource.choices")} className="max-h-[48vh] space-y-1 overflow-auto">
            {options.candidates.map((item, i) => <label key={item.key + ":" + i} className="flex items-center gap-2 rounded border border-border p-2">
                <input type="radio" name="studio-shared-source" checked={item.selectable && key === item.key}
                    disabled={!item.selectable || uncertain || busy} onChange={() => setKey(item.key)} />
                {item.storageKey && <img alt="" width="44" height="44" className="size-11 rounded object-contain" src={backendThumbUrl(item.storageKey, 96)} />}
                <span className="min-w-0 text-sm"><b>{item.name || t("studioSource.unknown")}</b>
                    {item.adopted && <span className="ml-2 text-xs">{t("studioSource.adopted")}</span>}
                    {item.aliases.length > 0 && <span className="block text-xs">{item.aliases.join(" · ")}</span>}
                    <span className="block text-xs text-muted-foreground">{t(item.sourceType === "library" ? "studioSource.library" : "studioSource.projection")}</span>
                    {item.assetId && <span className="block break-all text-xs text-muted-foreground">{item.assetId}</span>}
                    {item.sourceNodeId && item.sourceProjectId && <a className="inline-block py-1 text-xs text-primary underline" href={`/canvas/${encodeURIComponent(item.sourceProjectId)}?nodeId=${encodeURIComponent(item.sourceNodeId)}`}
                        target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>{t("studioSource.view")}</a>}
                    {!item.selectable && <span className="block text-xs">{item.reason || t("studioSource.unavailable")}</span>}
                </span>
            </label>)}
            {options.allowIndependent && <label className="flex items-center gap-2 rounded border border-border p-2 text-sm">
                <input type="radio" name="studio-shared-source" checked={key === "independent"} disabled={uncertain || busy}
                    onChange={() => setKey("independent")} />{t("studioSource.independent")}</label>}
            {!options.candidates.some(row => row.selectable) && <p className="text-xs text-muted-foreground">{t("studioSource.none")}</p>}
        </div>
        {error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{error}</p>}
    </Modal></>;
}
