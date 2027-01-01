import { useLayoutEffect, useRef, useState } from "react";
import { Button, Modal } from "antd";
import { Film, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { nextPlayablePreviewIndex, previewSourceReady, readPreviewPlayback, restorePreviewPlayback, resumePreviewPlayback, usePreviewVideoDeck, type PreviewPlayback } from "../drama-studio/studio-preview-playback";

export type FolderReviewSlot = { id: string; src?: string; sceneId: string };

/** A read-only view of the episode's selected file media. Its navigation is
 * independent of the editing selection (and never changes selections.json). */
export function FolderReviewPanel({ slots, title, onClose }: { slots: readonly FolderReviewSlot[]; title: string; onClose: () => void }) {
    const { t } = useTranslation();
    const indexOfFirst = nextPlayablePreviewIndex(slots, -1, slot => !!slot.src);
    const [selectedId, setSelectedId] = useState(() => slots[indexOfFirst]?.id ?? "");
    const currentIndex = slots.findIndex(slot => slot.id === selectedId);
    const slot = slots[currentIndex];
    const key = slot?.src ? JSON.stringify([slot.id, slot.src]) : "";
    const { deck, activate, prewarm } = usePreviewVideoDeck(slot?.src ?? "");
    const videoRef = useRef<HTMLVideoElement>(null);
    const pending = useRef<{key: string; playback: PreviewPlayback; resume: boolean} | null>(null);
    const [blockedKey, setBlockedKey] = useState("");
    const [failedKey, setFailedKey] = useState("");
    // A selection replaced on disk or a re-opened Backend session must not
    // inherit a stale automatic continuation. Preserve deliberate switches only.
    useLayoutEffect(()=>{
        if(pending.current?.key===key)return;
        pending.current=null;
        videoRef.current?.pause();
        setBlockedKey("");setFailedKey("");
    },[key]);
    const play = (video: HTMLVideoElement, targetKey: string) => void resumePreviewPlayback(video, () => {
        if (videoRef.current === video && video.paused) setBlockedKey(targetKey);
    });
    const finishSwitch = (video: HTMLVideoElement) => {
        if (videoRef.current !== video || deck[deck.active] !== slot?.src || pending.current?.key !== key || !previewSourceReady(video)) return;
        const transition = pending.current; pending.current = null;
        restorePreviewPlayback(video, transition.playback);
        // Distinct Clips can refer to the same bytes. Reuse the decoder, but
        // never reuse its old cursor (including an already-ended selection).
        video.currentTime = 0;
        if (transition.resume) play(video,key);
    };
    useLayoutEffect(()=>{
        if(videoRef.current && deck[deck.active]===slot?.src)finishSwitch(videoRef.current);
    },[key,deck.active,deck[deck.active]]);
    const select = (index: number, resume = false) => {
        const target = slots[index];
        if (!target?.src) return;
        const video = videoRef.current;
        if (target.id === slot?.id) {
            if (resume && video) { video.currentTime = 0; play(video, key); }
            return;
        }
        pending.current = video ? { key: JSON.stringify([target.id, target.src]), playback: readPreviewPlayback(video), resume } : null;
        video?.pause();
        activate(target.src);
        setBlockedKey(""); setFailedKey(""); setSelectedId(target.id);
    };
    return <Modal open width={900} title={title+" · "+t("studioLayout.finalPreviewCurrentSegments")} onCancel={onClose} footer={null}>
        <section className="space-y-3" data-testid="folder-continuous-review">
            <p className="text-sm text-muted-foreground">{t("studioLayout.finalContinuousPreview",{available:slots.filter(s=>!!s.src).length,total:slots.length})}</p>
            <div className="relative flex aspect-video max-h-[55vh] items-center justify-center overflow-hidden rounded-md bg-black">
                {slot?.src ? (["a","b"] as const).map(deckId=>{
                    const src=deck[deckId];if(!src)return null;
                    const active=deck.active===deckId;
                    return <video key={deckId} ref={active?videoRef:undefined} src={src} controls={active} muted={!active} playsInline preload="auto" aria-hidden={!active} tabIndex={active?0:-1}
                        className={active?"size-full object-contain":"pointer-events-none absolute size-px opacity-0"}
                        onLoadedMetadata={e=>finishSwitch(e.currentTarget)}
                        onLoadedData={e=>finishSwitch(e.currentTarget)}
                        onCanPlay={e=>finishSwitch(e.currentTarget)}
                        onPlaying={e=>{if(videoRef.current!==e.currentTarget)return;setBlockedKey("");setFailedKey("");const next=nextPlayablePreviewIndex(slots,currentIndex,row=>!!row.src);const nextSrc=next>=0?slots[next]?.src:"";prewarm(nextSrc??"");}}
                        onError={e=>{if(videoRef.current===e.currentTarget)setFailedKey(key);}}
                        onEnded={e=>{if(videoRef.current===e.currentTarget)select(nextPlayablePreviewIndex(slots,currentIndex,row=>!!row.src),true);}}
                        data-testid={active?"folder-review-video":"folder-review-preload"}/>;
                }) : <div className="text-center text-white/70"><Film className="mx-auto size-10"/><p>{t("folderProject.noVideo")}</p></div>}
                {failedKey===key&&key&&<div className="absolute inset-0 grid place-items-center bg-black/75 px-4 text-center text-sm text-white" role="alert"><div><p>{t("folderProject.reviewMediaError")}</p><Button className="!mt-2" onClick={()=>{if(videoRef.current){setFailedKey("");videoRef.current.load();}}}>{t("folderProject.refresh")}</Button></div></div>}
                {blockedKey===key&&key&&failedKey!==key&&<Button type="primary" className="!absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" onClick={()=>{if(videoRef.current)play(videoRef.current,key);}}>{t("studioLayout.finalContinuePlayback")}</Button>}
            </div>
            <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground" data-testid="folder-review-current">{slot?t("studioLayout.finalSegmentNumber",{segment:currentIndex+1})+" · "+slot.sceneId:t("studioLayout.finalNoPreview")}</span>
                <Button icon={<Play className="size-4"/>} disabled={!slot?.src} onClick={()=>{if(videoRef.current)play(videoRef.current,key);}}>{t("folderProject.playReview")}</Button>
            </div>
            <div className="flex max-h-40 flex-wrap gap-2 overflow-auto" aria-label={t("folderProject.storyboard")}>
                {slots.map((row,i)=><Button key={row.id} aria-pressed={row.id===selectedId} title={row.sceneId} type={row.id===selectedId?"primary":"default"} disabled={!row.src} onClick={()=>select(i)}>
                    {t("studioLayout.finalSegmentNumber",{segment:i+1})}{!row.src?" · "+t("folderProject.noVideo"):""}
                </Button>)}
            </div>
            <p className="text-xs text-muted-foreground">{t("folderProject.reviewHint")}</p>
        </section>
    </Modal>;
}
