import { Tooltip } from "antd";
import { PanelsTopLeft, Workflow } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useWorkbenchCanvasOverlayTarget } from "@/lib/canvas/canvas-host";
import { shouldSwitchWorkspace, type WorkspaceViewMode } from "./workspace-view-switcher-model";
import { cn } from "@/lib/utils";

export { WORKSPACE_VIEW_MODES, shouldSwitchWorkspace, type WorkspaceViewMode } from "./workspace-view-switcher-model";

export type WorkspaceViewSwitcherProps = {
    mode: WorkspaceViewMode;
    /** Use Studio’s floating, labeled workspace control, including inside its canvas dialog. */
    studioAnchor?: boolean;
    onSelect: (mode: WorkspaceViewMode) => void;
};

export function WorkspaceViewSwitcher({ mode, onSelect, studioAnchor = false }: WorkspaceViewSwitcherProps) {
    const { t } = useTranslation();
    const group = useRef<HTMLDivElement>(null);
    const focusNext = useRef<WorkspaceViewMode | null>(null);
    const overlay = useWorkbenchCanvasOverlayTarget();
    const onCanvas = studioAnchor && mode === "canvas";
    const header = onCanvas ? overlay?.querySelector<HTMLElement>("[data-studio-floating-host]") : null;

    useLayoutEffect(() => {
        if (focusNext.current !== mode || !group.current || onCanvas && !header) return;
        group.current.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
        focusNext.current = null;
    }, [mode, onCanvas, header]);

    const items = [
        { value: "production" as const, Icon: PanelsTopLeft, label: t("workspaceViewSwitcher.production"), short: t("workspaceViewSwitcher.studioShort") },
        { value: "canvas" as const, Icon: Workflow, label: t("workspaceViewSwitcher.canvas"), short: t("workspaceViewSwitcher.canvasShort") },
    ];
    const slotSize = "h-[50px] w-[100px] md:h-[38px] md:w-[10.5rem]";
    const content = (
        <div ref={group} role="group" aria-label={t("workspaceViewSwitcher.group")} data-testid="workspace-view-switcher"
            className={cn("flex items-center gap-1 rounded-full border border-border",
                studioAnchor ? cn(slotSize, "studio-floating-switch fixed left-1/2 -translate-x-1/2 bg-card/95 p-0.5 shadow-sm backdrop-blur", onCanvas ? "z-[85]" : "z-[65]") : "fixed left-1/2 top-3 z-[950] -translate-x-1/2 bg-card/90 p-1 shadow-lg backdrop-blur-xl")}>
            {items.map(({ value, Icon, label, short }) => {
                const active = mode === value;
                const hint = t(active ? value === "canvas" ? "workspaceViewSwitcher.currentCanvas" : "workspaceViewSwitcher.currentProduction"
                    : value === "canvas" ? "workspaceViewSwitcher.switchToCanvas" : "workspaceViewSwitcher.switchToProduction");
                return (
                    <Tooltip key={value} title={hint} placement="bottom" mouseLeaveDelay={0}>
                        <button type="button" data-testid={`workspace-view-${value}`} data-active={active ? "true" : "false"}
                            aria-pressed={active} aria-label={label}
                            onClick={() => { if (shouldSwitchWorkspace(mode, value)) { if (studioAnchor) focusNext.current = value; onSelect(value); } }}
                            className={cn("inline-flex items-center justify-center gap-1 rounded-full transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                                studioAnchor ? "h-full min-w-0 flex-1 cursor-pointer whitespace-nowrap text-xs font-medium" : "size-9",
                                active ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
                            <Icon className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden="true" />
                            {studioAnchor && <span className="hidden md:inline">{short}</span>}
                        </button>
                    </Tooltip>
                );
            })}
        </div>
    );
    if (studioAnchor) return onCanvas ? header && createPortal(content, header) : content;
    return typeof document === "undefined" ? null : createPortal(content, document.body);
}
