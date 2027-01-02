import type { ReactNode } from "react";
import { Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";

export function AgentPanelTabs<T extends string>({ value, items, theme, leading, right, onChange }: { value: T; items: { value: T; label: string; icon?: ReactNode; count?: number }[]; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; leading?: ReactNode; right?: ReactNode; onChange: (value: T) => void }) {
    const { t } = useTranslation();
    return (
        <div className="@container shrink-0 border-b px-2.5" style={{ borderColor: theme.node.stroke }}>
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 py-1 @min-[660px]:min-h-11 @min-[660px]:grid-cols-[auto_minmax(0,1fr)_auto]">
                {leading ? <div className="col-start-1 row-start-1 flex min-w-0 items-center">{leading}</div> : null}
                <nav className="col-span-full row-start-2 flex min-w-0 items-center gap-1 @min-[660px]:col-span-1 @min-[660px]:col-start-2 @min-[660px]:row-start-1" role="tablist" aria-label={t("agent.panel.content")}>
                    {items.map((item) => (
                        <Tooltip
                            key={item.value}
                            title={`${item.label}${item.count ? ` ${item.count}` : ""}`}
                            placement="top"
                            open={value === item.value ? false : undefined}
                            styles={{ root: { pointerEvents: "none" }, container: { pointerEvents: "none" } }}
                        >
                            <button type="button" role="tab" aria-label={`${item.label}${item.count ? ` ${item.count}` : ""}`} aria-selected={value === item.value} className={`flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-1 !text-[12px] leading-5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-current ${value === item.value ? "bg-muted font-medium" : "font-normal hover:bg-muted/60"}`} style={{ color: value === item.value ? theme.node.text : theme.node.muted }} onClick={() => onChange(item.value)}>
                                {item.icon ? <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true">{item.icon}</span> : null}
                                <span className="min-w-0 truncate">
                                    {item.label}
                                </span>
                                {item.count ? <span className="hidden rounded-full bg-black/5 px-1.5 text-[10px] tabular-nums @min-[420px]:inline dark:bg-white/10">{item.count}</span> : null}
                            </button>
                        </Tooltip>
                    ))}
                </nav>
                {right ? <div className="col-start-2 row-start-1 flex items-center gap-0.5 @min-[660px]:col-start-3">{right}</div> : null}
            </div>
        </div>
    );
}
