import type { ReactNode } from "react";
import { Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";

export function AgentPanelTabs<T extends string>({ value, items, theme, leading, right, onChange }: { value: T; items: { value: T; label: string; icon?: ReactNode; count?: number }[]; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; leading?: ReactNode; right?: ReactNode; onChange: (value: T) => void }) {
    const { t } = useTranslation();
    return (
        <div className="@container shrink-0 border-b px-2.5 @min-[520px]:px-3" style={{ borderColor: theme.node.stroke }}>
            <div className="flex min-h-11 min-w-0 items-center gap-0.5">
                {leading ? <div className="flex min-w-0 shrink-0 items-center overflow-hidden">{leading}</div> : null}
                <nav className="flex min-w-0 flex-1 items-center justify-start gap-0.5" role="tablist" aria-label={t("agent.panel.content")}>
                    {items.map((item) => (
                        <Tooltip key={item.value} title={`${item.label}${item.count ? ` ${item.count}` : ""}`} placement="bottom">
                            <button type="button" role="tab" aria-label={`${item.label}${item.count ? ` ${item.count}` : ""}`} aria-selected={value === item.value} className={`relative flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-1.5 @min-[520px]:px-2.5 !text-[12px] leading-5 transition-colors hover:bg-black/5 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-current dark:hover:bg-white/10 ${value === item.value ? "font-medium after:absolute after:-bottom-[10px] after:left-1.5 after:right-1.5 after:h-0.5 after:rounded-full after:bg-current @min-[520px]:after:left-2 @min-[520px]:after:right-2" : "font-normal"}`} style={{ color: value === item.value ? theme.node.text : theme.node.muted }} onClick={() => onChange(item.value)}>
                                {item.icon ? <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true">{item.icon}</span> : null}
                                <span className="hidden min-w-0 flex-wrap items-center justify-center gap-x-1 gap-y-0.5 @min-[520px]:inline-flex">
                                    {item.label}
                                </span>
                                {item.count ? <span className="hidden rounded-full bg-black/5 px-1.5 text-[10px] tabular-nums @min-[520px]:inline dark:bg-white/10">{item.count}</span> : null}
                            </button>
                        </Tooltip>
                    ))}
                </nav>
                {right ? <div className="flex shrink-0 items-center gap-0.5">{right}</div> : null}
            </div>
        </div>
    );
}
