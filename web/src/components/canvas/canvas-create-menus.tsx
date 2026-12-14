import { useEffect, useRef } from "react";
import { Group, ImageIcon, List, ListRestart, Music2, Package, Settings2, Video, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useCanvasTransientEscape } from "@/lib/canvas/canvas-host";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { listNodeDefinitions, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { getNodeSpec } from "@/constant/canvas";
import { CanvasNodeType, type ConnectionHandle, type Position } from "@/types/canvas";

export type PendingConnectionCreate = {
    /** 为 null 时表示从画布空白处右键打开，创建的节点不带输入引用。 */
    connection: ConnectionHandle | null;
    position: Position;
};

// Chromium can drop the first compatibility click on a menu opened by a long
// touch drag. Confirm a stationary single tap once, without consuming a scroll,
// double-firing a creation command, or replacing the keyboard/mouse click path.
function useCreateMenuRef() {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const menu = ref.current;
        if (!menu) return;
        let start: Touch | undefined;
        let confirmed: HTMLButtonElement | null = null;
        const begin = (event: TouchEvent) => {
            confirmed = null;
            start = event.touches.length === 1 ? event.touches[0] : undefined;
        };
        const move = (event: TouchEvent) => {
            const point = event.changedTouches[0];
            if (!start || !point || point.identifier !== start.identifier || Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) > 8) start = undefined;
        };
        const end = (event: TouchEvent) => {
            move(event);
            if (!start || event.touches.length || !event.cancelable) return;
            start = undefined;
            const button = (event.target as Element).closest("button");
            if (!button || !menu.contains(button)) return;
            event.preventDefault();
            confirmed = button;
            button.click();
        };
        // A device may still deliver a compatibility click after touchend.
        const ignoreDuplicate = (event: MouseEvent) => {
            if ((event as PointerEvent).pointerType !== "touch" || !confirmed?.contains(event.target as Node)) return;
            event.preventDefault();
            event.stopPropagation();
        };
        menu.addEventListener("click", ignoreDuplicate, true);
        menu.addEventListener("touchstart", begin, { passive: true });
        menu.addEventListener("touchmove", move, { passive: true });
        menu.addEventListener("touchend", end, { passive: false });
        return () => {
            menu.removeEventListener("click", ignoreDuplicate, true);
            menu.removeEventListener("touchstart", begin);
            menu.removeEventListener("touchmove", move);
            menu.removeEventListener("touchend", end);
        };
    }, []);
    return ref;
}

// Keep menus in screen coordinates; moving the popup must not move the new node.
function menuPosition(anchor: Position) {
    return {
        left: `clamp(8px, ${anchor.x}px, 100% - 248px)`,
        top: `clamp(56px, ${anchor.y}px, 100% - var(--menu-height) - var(--menu-inset))`,
    };
}

export function ConnectionCreateMenu({
    pending,
    anchor,
    onCreate,
    onClose,
}: {
    pending: PendingConnectionCreate;
    anchor: Position;
    onCreate: (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio | CanvasNodeType.Loop | CanvasNodeType.Prop | CanvasNodeType.Group) => void;
    onClose: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    useCanvasTransientEscape(true, onClose);
    const menuRef = useCreateMenuRef();
    return (
        <div
            className="canvas-create-popover absolute z-[120] w-[240px] overflow-y-auto overscroll-contain rounded-2xl border p-2 shadow-2xl backdrop-blur"
            ref={menuRef}
            data-canvas-transient-tool
            data-connection-create-menu
            data-canvas-no-zoom
            style={{ ...menuPosition(anchor), background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="sticky top-0 z-10 mb-1.5 flex items-center justify-between px-1" style={{ background: theme.node.panel }}>
                <span className="text-sm font-medium" style={{ color: theme.node.muted }}>
                    {t(pending.connection ? "canvas.createMenu.fromNode" : "canvas.createMenu.blank")}
                </span>
                <button type="button" className="grid size-7 touch-none place-items-center rounded-lg text-base opacity-55 transition hover:bg-white/10 hover:opacity-100" onClick={onClose} aria-label={t("canvas.createMenu.close")}>
                    ×
                </button>
            </div>
            <div className="grid gap-0.5">
                <ConnectionCreateOption theme={theme} icon={<Settings2 className="size-4" />} title={t("canvas.createMenu.config")} description={t("canvas.createMenu.configDescription")} onClick={() => onCreate(CanvasNodeType.Config)} />
                <ConnectionCreateOption theme={theme} icon={<ListRestart className="size-4" />} title={t("canvas.createMenu.loop")} description={t("canvas.createMenu.loopDescription")} onClick={() => onCreate(CanvasNodeType.Loop)} />
                <ConnectionCreateOption theme={theme} icon={<List className="size-4" />} title={t("canvas.createMenu.text")} description={t("canvas.createMenu.textDescription")} onClick={() => onCreate(CanvasNodeType.Text)} />
                <ConnectionCreateOption theme={theme} icon={<ImageIcon className="size-4" />} title={t("canvas.createMenu.image")} onClick={() => onCreate(CanvasNodeType.Image)} />
                <ConnectionCreateOption theme={theme} icon={<Video className="size-4" />} title={t("canvas.createMenu.video")} onClick={() => onCreate(CanvasNodeType.Video)} />
                <ConnectionCreateOption theme={theme} icon={<Music2 className="size-4" />} title={t("canvas.createMenu.audio")} onClick={() => onCreate(CanvasNodeType.Audio)} />
                <ConnectionCreateOption theme={theme} icon={<Package className="size-4" />} title={t("canvas.nodeTypes.prop")} onClick={() => onCreate(CanvasNodeType.Prop)} />
                <ConnectionCreateOption theme={theme} icon={<Group className="size-4" />} title={t("canvas.createMenu.group")} description={t(pending.connection ? "canvas.createMenu.groupDescription" : "canvas.createMenu.groupEmptyDescription")} onClick={() => onCreate(CanvasNodeType.Group)} />
            </div>
        </div>
    );
}

export function ConnectionCreateOption({ theme, icon, title, description, onClick }: { theme: (typeof canvasThemes)[keyof typeof canvasThemes]; icon: React.ReactNode; title: string; description?: string; onClick?: () => void }) {
    return (
        <button
            type="button"
            className="flex h-12 w-full cursor-pointer items-center gap-2.5 rounded-xl px-2 text-left transition"
            style={{ color: theme.node.text }}
            onClick={onClick}
            onMouseEnter={(event) => (event.currentTarget.style.background = theme.node.fill)}
            onMouseLeave={(event) => (event.currentTarget.style.background = "transparent")}
        >
            <span className="grid size-9 shrink-0 place-items-center rounded-lg" style={{ background: theme.node.fill, color: theme.node.muted }}>
                {icon}
            </span>
            <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-sm font-medium leading-5">{title}</span>
                {description ? (
                    <span className="mt-0.5 block truncate text-xs" style={{ color: theme.node.muted }}>
                        {description}
                    </span>
                ) : null}
            </span>
        </button>
    );
}

export function NodeCreateMenu({ position, onCreate, onClose }: { position: Position; onCreate: (type: string) => void; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    useCanvasTransientEscape(true, onClose);
    useNodeRegistryVersion();
    const menuRef = useCreateMenuRef();
    const definitions = listNodeDefinitions().filter((def) => def.showInCreateMenu !== false);
    // Close automatically when clicking outside the menu.
    useEffect(() => {
        const handlePointerDown = (event: PointerEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
        };
        document.addEventListener("pointerdown", handlePointerDown, true);
        return () => document.removeEventListener("pointerdown", handlePointerDown, true);
    }, [onClose]);
    return (
        <div
            ref={menuRef}
            className="canvas-create-popover absolute z-[120] w-[240px] overflow-y-auto overscroll-contain rounded-2xl border p-2 shadow-2xl backdrop-blur thin-scrollbar"
            data-canvas-no-zoom
            style={{ ...menuPosition(position), background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="mb-1.5 flex items-center justify-between px-1">
                <span className="text-sm font-medium" style={{ color: theme.node.muted }}>
                    {t("canvas.createMenu.select")}
                </span>
                <button type="button" className="grid size-7 place-items-center rounded-lg opacity-55 transition hover:opacity-100" onClick={onClose} aria-label={t("canvas.createMenu.close")}>
                    <X className="size-4" />
                </button>
            </div>
            <div className="grid gap-0.5">
                {definitions.map((def) => (
                    <ConnectionCreateOption key={def.type} theme={theme} icon={def.icon} title={getNodeSpec(def.type).title} description={def.description} onClick={() => onCreate(def.type)} />
                ))}
            </div>
        </div>
    );
}
