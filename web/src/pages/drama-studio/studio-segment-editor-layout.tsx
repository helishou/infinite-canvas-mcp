import { useRef, type ReactNode, type KeyboardEventHandler, type CSSProperties } from "react";

/** Single left scroll pane and independent preview pane. Desktop resizes the same mounted content;
 * narrow screens stack both in one scrolling area rather than shrinking the editor to unreadable width. */
export function SegmentEditorSplit({ ratio, onRatioChange, tabs, main, side, onKeyDown }: {
    ratio: number; onRatioChange: (value: number) => void; tabs: ReactNode;
    main: ReactNode; side: ReactNode; onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}) {
    const container = useRef<HTMLDivElement>(null);
    const clamp = (value: number) => Math.min(85, Math.max(35, value));
    const update = (clientX: number) => {
        const box = container.current?.getBoundingClientRect();
        if (box?.width) onRatioChange(clamp((clientX - box.left) * 100 / box.width));
    };
    return <div ref={container} data-studio-editor-layout onKeyDown={onKeyDown}
        className="flex h-[calc(100dvh-172px)] min-h-0 min-w-0 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        <div className="flex min-w-0 flex-col lg:min-h-0 lg:shrink-0 lg:basis-[var(--editor-ratio)]" style={{ "--editor-ratio": `${ratio}%` } as CSSProperties} data-studio-editor-main>
            <div className="sticky top-0 z-10 border-b border-border bg-background px-3 py-1 lg:static">{tabs}</div>
            <div className="min-w-0 p-3 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:p-4">{main}</div>
        </div>
        <div role="separator" tabIndex={0} aria-label="调整编辑区与预览区宽度" aria-orientation="vertical"
            aria-valuemin={35} aria-valuemax={85} aria-valuenow={Math.round(ratio)} data-studio-editor-divider
            onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); update(event.clientX); }}
            onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) update(event.clientX); }}
            onKeyDown={event => {
                if (["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) {
                    event.preventDefault(); onRatioChange(clamp(event.key === "Home" ? 35 : event.key === "End" ? 85 : ratio + (event.key === "ArrowLeft" ? -5 : 5)));
                }
            }} className="hidden w-2 shrink-0 cursor-col-resize touch-none border-x border-border bg-muted/50 hover:bg-primary/20 focus:bg-primary/20 lg:block" />
        <aside className="min-w-0 shrink-0 space-y-3 border-t lg:flex-1 border-border bg-muted/20 p-3 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:p-4" data-studio-editor-side>{side}</aside>
    </div>;
}
