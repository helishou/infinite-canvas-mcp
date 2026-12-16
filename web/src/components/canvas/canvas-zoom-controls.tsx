import { Compass, Focus, HelpCircle, Scan, Palette } from "lucide-react";
import { useState } from "react";
import { Button, Popover, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { CanvasAppearancePanel } from "./canvas-appearance-panel";
import { CanvasShortcutsDialog } from "./canvas-shortcuts-dialog";
import { useCanvasTransientEscape } from "@/lib/canvas/canvas-host";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

type CanvasZoomControlsProps = {
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    onBackgroundModeChange: (mode: CanvasBackgroundMode) => void;
    onShowImageInfoChange: (show: boolean) => void;
    onFitAll: () => void;
    scale: number;
    onScaleChange: (scale: number) => void;
    onReset: () => void;
    isMiniMapOpen: boolean;
    onToggleMiniMap: () => void;
};

export function CanvasZoomControls({ scale, onScaleChange, onReset, onFitAll, isMiniMapOpen, onToggleMiniMap, backgroundMode, showImageInfo, onBackgroundModeChange, onShowImageInfoChange }: CanvasZoomControlsProps) {
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [appearanceOpen, setAppearanceOpen] = useState(false);
    useCanvasTransientEscape(appearanceOpen, () => setAppearanceOpen(false));
    const { t } = useTranslation();
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const dockStyle = { color: theme.toolbar.item };
    const activeStyle = { background: theme.toolbar.activeBg, color: theme.toolbar.activeText };

    return (
        <div data-canvas-zoom-controls className="canvas-zoom-dock" onMouseDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
            {/* 高度与滑块宽度由 canvas-workspace-chrome.css 的 40px / 64px 统一定义；
                毛玻璃底（半透明背景 + 1px 极淡描边）在 canvas-workspace-chrome.css 里。 */}
            <div className="flex items-center gap-1 px-2" style={dockStyle}>
                <Tooltip title={isMiniMapOpen ? t("canvas.miniMapClose") : t("canvas.miniMapOpen")}>
                    <Button
                        type="text"
                        className="!h-8 !w-8 !min-w-8 !p-0"
                        style={isMiniMapOpen ? activeStyle : { color: theme.toolbar.item }}
                        icon={<Compass className="size-4" />}
                        onClick={onToggleMiniMap}
                        aria-label={isMiniMapOpen ? t("canvas.miniMapClose") : t("canvas.miniMapOpen")}
                    />
                </Tooltip>
                <Tooltip title={t("canvas.resetView")}>
                    <Button type="text" className="!h-8 !w-8 !min-w-8 !p-0" style={{ color: theme.toolbar.item }} icon={<Focus className="size-4" />} onClick={onReset} aria-label={t("canvas.resetView")} />
                </Tooltip>
                <Tooltip title={t("canvas.navigation.fitAllShortcut")}><Button type="text" className="!h-8 !w-8 !min-w-8 !p-0" style={{ color: theme.toolbar.item }} icon={<Scan className="size-4" />} onClick={onFitAll} aria-label={t("canvas.navigation.fitAll")} /></Tooltip>
                <Tooltip title={t("canvas.zoom")}>
                    <input
                        type="range"
                        min="5"
                        max="100"
                        step="1"
                        value={Math.round(scale * 100)}
                        style={{ accentColor: theme.node.activeStroke }}
                        onChange={(event) => onScaleChange(Number(event.target.value) / 100)}
                        aria-label={t("canvas.zoom")}
                    />
                </Tooltip>
                <span data-canvas-zoom-percent className="w-10 text-right text-xs tabular-nums" style={{ color: theme.node.muted }}>
                    {Math.round(scale * 100)}%
                </span>
                <Popover destroyOnHidden open={appearanceOpen} onOpenChange={setAppearanceOpen} trigger="click" placement="topLeft" content={<CanvasAppearancePanel {...{backgroundMode, showImageInfo, onBackgroundModeChange, onShowImageInfoChange}} />}><Button type="text" className="!h-8 !w-8 !min-w-8 !p-0" style={appearanceOpen ? activeStyle : { color: theme.toolbar.item }} aria-label={t("canvas.toolbar.appearance")} icon={<Palette className="size-4" />} /></Popover>
                <Tooltip title={t("canvas.shortcuts")}>
                    <Button type="text" className="!h-8 !w-8 !min-w-8 !p-0" style={shortcutsOpen ? activeStyle : { color: theme.toolbar.item }} icon={<HelpCircle className="size-4" />} onClick={() => setShortcutsOpen(true)} aria-label={t("canvas.shortcuts")} />
                </Tooltip>
            </div>
            <CanvasShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </div>
    );
}
