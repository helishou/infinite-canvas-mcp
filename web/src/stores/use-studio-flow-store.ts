import { create } from "zustand";
import type { StudioFlowSignals } from "@/components/agent/agent-studio-flow";
import type { ProductionStageValue } from "@/pages/drama/production-progress";
import type { DramaStageReport } from "@/services/backend-api";

/**
 * drama-studio 页的制作真值：导演面板「总流程」从这里读。
 * 画布工作区 store（useProductionWorkspaceStore）在制作台页面不接线，
 * 直接依赖它会让面板把已完成的制作当成「写作大纲 0/6」。
 *
 * 制作台里导演跟着剧目步骤推进，所以「总流程」用后端 /drama/:id/stage 的剧目六段；
 * 分集游标与信号只在没有剧目阶段（例如画布工作区单独开面板）时兜底。
 */
type StudioFlowState = {
    episodeId: string;
    signals: StudioFlowSignals | null;
    stageCursor: ProductionStageValue | null;
    dramaStage: DramaStageReport | null;
    setFlow: (episodeId: string, signals: StudioFlowSignals | null, stageCursor: ProductionStageValue | null, dramaStage?: DramaStageReport | null) => void;
};

export const useStudioFlowStore = create<StudioFlowState>((set) => ({
    episodeId: "",
    signals: null,
    stageCursor: null,
    dramaStage: null,
    setFlow: (episodeId, signals, stageCursor, dramaStage = null) => set((prev) => (
        prev.episodeId === episodeId
        && JSON.stringify(prev.signals) === JSON.stringify(signals)
        && JSON.stringify(prev.stageCursor) === JSON.stringify(stageCursor)
        && JSON.stringify(prev.dramaStage) === JSON.stringify(dramaStage)
            ? prev
            : { episodeId, signals, stageCursor, dramaStage }
    )),
}));