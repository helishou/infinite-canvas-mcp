import { useEffect, useState } from "react";
import { Alert, Button } from "antd";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { fetchBackendDramaEpisode } from "@/services/backend-api";

/**
 * 制作入口收敛用的旧地址重定向：
 * - /drama、/production、/director 只保留旧书签兼容；
 * - 分集深链统一改写为 /drama-studio?dramaId&episodeId；
 * - 场景制作归属画布或分集，没有独立页面，历史链接回到制作首页。
 */

export function ProductionAliasRedirect() {
    const { search, hash } = useLocation();
    return <Navigate to={{ pathname: "/drama-studio", search, hash }} replace />;
}

export function EpisodeProductionRedirect() {
    const { episodeId = "" } = useParams();
    return <EpisodeProductionLookup key={episodeId} episodeId={episodeId} />;
}

function EpisodeProductionLookup({ episodeId }: { episodeId: string }) {
    const { search, hash } = useLocation();
    const navigate = useNavigate();
    const { t } = useTranslation();
    const [dramaId, setDramaId] = useState<string>();
    const [failed, setFailed] = useState(false);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        let active = true;
        setFailed(false);
        void fetchBackendDramaEpisode(episodeId)
            .then(result => { if (active) { const id = result.episode?.dramaId || ""; if (id) setDramaId(id); else setFailed(true); } })
            .catch(() => { if (active) setFailed(true); });
        return () => { active = false; };
    }, [episodeId, retry]);
    if (failed) return <div className="mx-auto max-w-[720px] space-y-4 p-6">
        <Alert type="error" showIcon message={t("director.atomic.episodeGone")} />
        <div className="flex gap-2"><Button onClick={() => setRetry(value => value + 1)}>{t("director.refresh")}</Button><Button type="text" onClick={() => navigate("/drama-studio")}>{t("director.back")}</Button></div>
    </div>;
    if (!dramaId) return <div className="p-6 text-sm text-muted-foreground">{t("drama.production.loading")}</div>;
    const query = new URLSearchParams(search);
    query.set("dramaId", dramaId);
    query.set("episodeId", episodeId);
    return <Navigate to={{ pathname: "/drama-studio", search: query.toString(), hash }} replace />;
}

export function SceneProductionRedirect() {
    return <ProductionAliasRedirect />;
}

export function CanvasProductionRedirect() {
    const { projectId } = useParams();
    const { search, hash } = useLocation();
    return projectId
        ? <Navigate to={{ pathname: `/canvas/${encodeURIComponent(projectId)}`, search, hash }} replace />
        : <ProductionAliasRedirect />;
}
