import { Tooltip } from "antd";
import { PanelsTopLeft, Workflow } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { shouldSwitchWorkspace, type WorkspaceViewMode } from "./workspace-view-switcher-model";
import { cn } from "@/lib/utils";

export { WORKSPACE_VIEW_MODES, shouldSwitchWorkspace, type WorkspaceViewMode } from "./workspace-view-switcher-model";

export type WorkspaceViewSwitcherProps = {
    mode: WorkspaceViewMode;
    onSelect: (mode: WorkspaceViewMode) => void;
};

export function WorkspaceViewSwitcher({ mode, onSelect }: WorkspaceViewSwitcherProps) {
    const { t } = useTranslation();
    const group = useRef<HTMLDivElement>(null);
    const focusNext = useRef<WorkspaceViewMode | null>(null);

    useLayoutEffect(() => {
        if (focusNext.current !== mode || !group.current) return;
        group.current.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
        focusNext.current = null;
    }, [mode]);

    const items = [
        { value: "production" as const, Icon: PanelsTopLeft, label: t("workspaceViewSwitcher.production") },
        { value: "canvas" as const, Icon: Workflow, label: t("workspaceViewSwitcher.canvas") },
    ];

    const content = (
        <div
            ref={group}
            role="group"
            aria-label={t("workspaceViewSwitcher.group")}
            data-testid="workspace-view-switcher"
            className={cn(
                "fixed left-1/2 top-3 z-[950] flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-card/90 p-1 shadow-lg backdrop-blur-xl",
            )}
        >
            {items.map(({ value, Icon, label }) => {
                const active = value === mode;
                const ariaLabel = active
                    ? value === "production"
                        ? t("workspaceViewSwitcher.currentProduction")
                        : t("workspaceViewSwitcher.currentCanvas")
                    : value === "production"
                        ? t("workspaceViewSwitcher.switchToProduction")
                        : t("workspaceViewSwitcher.switchToCanvas");
                return (
                    <Tooltip key={value} title={label} placement="bottom">
                        <button
                            type="button"
                            data-testid={`workspace-view-${value}`}
                            aria-label={ariaLabel}
                            aria-pressed={active}
                            data-active={active}
                            onClick={() => {
                                if (shouldSwitchWorkspace(mode, value)) focusNext.current = value;
                                onSelect(value);
                            }}
                            className={cn(
                                "flex size-9 items-center justify-center rounded-full transition-colors",
                                active
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                            )}
                        >
                            <Icon className="size-4" aria-hidden="true" />
                        </button>
                    </Tooltip>
                );
            })}
        </div>
    );

    return typeof document === "undefined" ? null : createPortal(content, document.body);
}
