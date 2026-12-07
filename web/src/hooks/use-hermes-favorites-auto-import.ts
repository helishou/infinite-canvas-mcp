import { useEffect } from "react";
import { App } from "antd";
import { useTranslation } from "react-i18next";

import { fetchHermesFavorites, syncHermesFavoriteProviders, type HermesFavoriteReport } from "@/services/api/image";
import { useConfigStore, type ChannelModel, type ModelChannel } from "@/stores/use-config-store";

/** 仅本页加载后跑一次；StrictMode 的 effect 双执行也不会重复导入。 */
let autoImportStarted = false;

/** 记下处理过的收藏 id：用户手动删掉的模型不会被下次开页又加回来。 */
const IMPORTED_KEY = "infinite-canvas:hermes-favorite-imported";

function readImported(): Set<string> {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(IMPORTED_KEY) ?? "[]");
        return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
    } catch {
        return new Set();
    }
}

function writeImported(ids: Iterable<string>) {
    try {
        localStorage.setItem(IMPORTED_KEY, JSON.stringify([...ids]));
    } catch {
        /* 隐私模式等写入失败时最多退化成每次开页重新补齐，不影响导入 */
    }
}

/** 把收藏里可用的 ACP modelId 并入所有 Hermes 渠道；已存在的模型保留手工字段。 */
function mergeReadyFavorites(channels: ModelChannel[], ids: string[]) {
    let added = 0;
    const next = channels.map((channel) => {
        if (channel.kind !== "hermes") return channel;
        const seen = new Set(channel.models.map((model) => model.name));
        const fresh = ids.filter((id) => !seen.has(id));
        if (!fresh.length) return channel;
        added += fresh.length;
        const models: ChannelModel[] = [...channel.models, ...fresh.map((name) => ({ name, capability: "text" as const }))];
        return { ...channel, models };
    });
    return { channels: next, added };
}

/** 后端/ACP 刚启动时可能短暂不可用，重试几次再放弃。 */
async function loadFavorites(): Promise<HermesFavoriteReport> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            let report = await fetchHermesFavorites();
            // 收藏引用了全局 Hermes 有、画布 profile 没有的 provider：静默补齐后重读目录。
            // 同步会重启 ACP；有活跃对话时 restart 会拒绝，此时只用现有可用项。
            if (report.missingProviders.length) {
                try {
                    await syncHermesFavoriteProviders(report.missingProviders);
                    report = await fetchHermesFavorites();
                } catch {
                    /* provider 补不齐不影响导入当前已可用的收藏 */
                }
            }
            return report;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        }
    }
    throw lastError;
}

/**
 * 启动后自动把 Hermes 收藏里「当前可用」的模型导入画布 Hermes 渠道。
 * 用户不需要打开设置或点导入；导入结果直接写回配置。
 */
export function useHermesFavoritesAutoImport() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const hydrated = useConfigStore((state) => state.hydrated);
    const hasHermesChannel = useConfigStore((state) => state.config.channels.some((channel) => channel.kind === "hermes"));

    useEffect(() => {
        if (!hydrated || !hasHermesChannel || autoImportStarted) return;
        autoImportStarted = true;
        void (async () => {
            let report: HermesFavoriteReport;
            try {
                report = await loadFavorites();
            } catch {
                // 后端或 ACP 没就绪：允许下次进入页面再试。
                autoImportStarted = false;
                return;
            }
            const ready = report.items.filter((item) => item.status === "ready").map((item) => item.id);
            if (!ready.length) return;
            const imported = readImported();
            const candidates = ready.filter((id) => !imported.has(id));
            const state = useConfigStore.getState();
            const { channels, added } = mergeReadyFavorites(state.config.channels, candidates);
            if (!added) {
                // 已处理过的收藏全部记下：之后用户在渠道里删掉模型，不会被自动加回来。
                writeImported(new Set([...imported, ...ready]));
                return;
            }
            state.updateConfig("channels", channels);
            writeImported(new Set([...imported, ...ready]));
            message.success(t("config.channelEditor.favoriteImported", { added, skipped: report.items.length - ready.length }));
        })();
    }, [hydrated, hasHermesChannel, message, t]);
}
