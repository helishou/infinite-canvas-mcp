import { Tooltip } from "antd";
import { PanelsTopLeft, Workflow } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useWorkbenchCanvasOverlayTarget } from "@/lib/canvas/canvas-host";
import { shouldSwitchWorkspace, type WorkspaceViewMode } from "./workspace-view-switcher-model";
import { cn } from "@/lib/utils";
import "./workspace-view-switcher.css";

export { WORKSPACE_VIEW_MODES, shouldSwitchWorkspace, type WorkspaceViewMode } from "./workspace-view-switcher-model";

export type WorkspaceViewSwitcherProps = {
    mode: WorkspaceViewMode;
    /** Anchor to the existing Studio title row rather than the application header. */
    studioAnchor?: boolean;
    onSelect: (mode: WorkspaceViewMode) => void;
};

export function WorkspaceViewSwitcher({ mode, onSelect, studioAnchor = false }: WorkspaceViewSwitcherProps) {
    const { t } = useTranslation();
    const group = useRef<HTMLDivElement>(null);
    const anchor = useRef<HTMLSpanElement>(null);
    const [viewportTop, setViewportTop] = useState<number | undefined>(undefined);
    const overlay = useWorkbenchCanvasOverlayTarget();
    const header = mode === "canvas" ? overlay?.querySelector<HTMLElement>("[data-workspace-floating-host]") : null;
    // The underlay remains mounted while its canvas dialog is visible. Measure
    // the same row in both modes and always render in a viewport-fixed portal;
    // neither the canvas toolbar nor its font/reset CSS is a positioning input.
    useLayoutEffect(() => {
        const commandRow = studioAnchor ? anchor.current?.closest<HTMLElement>(".studio-command-header") : null;
        const shell = document.querySelector<HTMLElement>("[data-workspace-header]");
        const sync = () => setViewportTop(commandRow ? commandRow.getBoundingClientRect().top + 5 :
            shell ? shell.getBoundingClientRect().bottom + 5 : undefined);
        sync();
        const observer = new ResizeObserver(sync);
        if (commandRow) observer.observe(commandRow);
        if (shell) observer.observe(shell);
        observer.observe(document.documentElement);
        const underlay = anchor.current?.closest("[data-workbench-underlay]");
        if (underlay) observer.observe(underlay);
        window.addEventListener("resize", sync);
        return () => { observer.disconnect(); window.removeEventListener("resize", sync); };
    }, [studioAnchor]);
    const focusNext = useRef<WorkspaceViewMode | null>(null);
    useLayoutEffect(() => {
        if (!overlay || !header || !group.current) return;
        const sync = () => overlay.style.setProperty("--studio-switch-bottom", `${group.current!.getBoundingClientRect().bottom - overlay.getBoundingClientRect().top + 6}px`);
        sync();
        overlay.dataset.workspaceViewSwitchActive = "";
        const observer = new ResizeObserver(sync);
        observer.observe(group.current);
        return () => { observer.disconnect(); delete overlay.dataset.workspaceViewSwitchActive; overlay.style.removeProperty("--studio-switch-bottom"); };
    }, [header, overlay, viewportTop]);

    useLayoutEffect(() => {
        if (focusNext.current !== mode || !group.current || mode === "canvas" && !header) return;
        // WorkbenchCanvas focuses its dialog when it opens. Focus the
        // activated choice after that effect, never the transient body portal.
        const frame = requestAnimationFrame(() => {
            const selected = group.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
            if (!selected) return;
            selected.focus({ preventScroll: true });
            focusNext.current = null;
        });
        return () => cancelAnimationFrame(frame);
    }, [mode, overlay, header]);

    const items = [
        { value: "production" as const, Icon: PanelsTopLeft, label: t("workspaceViewSwitcher.production"), short: t("workspaceViewSwitcher.studioShort") },
        { value: "canvas" as const, Icon: Workflow, label: t("workspaceViewSwitcher.canvas"), short: t("workspaceViewSwitcher.canvasShort") },
    ];
    const content = (
        <div ref={group} role="group" aria-label={t("workspaceViewSwitcher.group")} data-testid="workspace-view-switcher"
            style={{ top: viewportTop }}
            className={cn("workspace-view-switcher rounded-full border border-border bg-card/95 shadow-sm backdrop-blur", header ? "z-[85]" : mode === "canvas" ? "z-[950]" : "z-[65]")}>
            {items.map(({ value, Icon, label, short }) => {
                const active = mode === value;
                const hint = t(active ? value === "canvas" ? "workspaceViewSwitcher.currentCanvas" : "workspaceViewSwitcher.currentProduction"
                    : value === "canvas" ? "workspaceViewSwitcher.switchToCanvas" : "workspaceViewSwitcher.switchToProduction");
                return (
                    <Tooltip key={value} title={hint} placement="bottom" mouseLeaveDelay={0}
                        styles={{ root: { pointerEvents: "none" } }} destroyOnHidden>
                        <button type="button" data-testid={`workspace-view-${value}`} data-active={active ? "true" : "false"}
                            aria-pressed={active} aria-label={label}
                            onClick={() => { if (shouldSwitchWorkspace(mode, value)) { focusNext.current = value; onSelect(value); } }}
                            className={cn("workspace-view-switcher-button rounded-full transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                                active ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
                            <Icon className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden="true" />
                            <span className="workspace-view-switcher-label">{short}</span>
                        </button>
                    </Tooltip>
                );
            })}
        </div>
    );
    return <>
        <span ref={anchor} className="contents" aria-hidden="true" />
        {typeof document !== "undefined" && (header ? createPortal(content, header) : createPortal(content, document.body))}
    </>;
}
