// 空镜头表自动补分镜的纯产物真值判定（无 IO，便于单测）。
//
// 背景：script 作业可能"假成功"——拆镜回包 parse 成功但 scenes/beats 为空（0 个合法镜头），
// 旧路径写回 0 镜、syncCanvasDirect 发布空稿、作业标 succeeded；调度据此认为 script 已完成不再补排，
// assets 阶段随后对空 published 反复 sync-clips 400（ASSETS_SYNC_FAILED）并重复 publish 空版本。
// 本判定只回答："这一集是否应当由调度把 script(+assets) 正规重新排队一次"。
//
// 去重：activeScript（存在 queued/running 的 script 作业）为真时一律不重排——既不打断在途分镜
// （ep1 v1 那种 shots=0 但 script 仍 running 的"剧本/资产就绪、等分镜"正常中间态），也保证 reset 后
// 下一轮 plan 看到 queued script 不再重复 reset。
// 上限：autoRequeues >= cap 不再自动重排，防极端情况死循环。
// 本次未在 runScript 加 STORYBOARD_EMPTY 空回包硬抛：回捞 Dec24 已完成的分镜任务
// （ep3 canvas-text-095b9a70 约 70 镜、ep4 canvas-text-f39b94c2 65 镜）表明 LLM 实际返回了
// 有效 scenes/beats，只是写回制作稿丢失而作业仍记 succeeded；硬失败会误伤 recoveryTaskId 的
// 幂等重放。无论是空回包假成功、还是有效分镜丢写回，遗留 succeeded 空稿统一由本自动补排加
// syncClips 空结构投影 no-op（production-runner.ts）兜底恢复。
export interface EmptyStoryboardInput {
    /** script 阶段作业状态；主触发要求 "succeeded"（假成功终态）。 */
    scriptStatus?: string;
    /** 是否已有 queued/running 的 script 作业（去重 + 不打断在途分镜）。 */
    activeScript: boolean;
    draftShots: number;
    draftSegments: number;
    publishedShots: number;
    publishedSegments: number;
    /** 有剧本场次 / 资产计划 / 角色登记 / 原文 plot/synopsis/chapter 之一，避免对真空集/废弃集误拆。 */
    hasSourceMaterial: boolean;
    /** 本进程已自动重排次数（按 剧目:分集 计数）。 */
    autoRequeues: number;
    cap: number;
    archived?: boolean;
    /** 备选触发：assets 作业反复撞空 published 镜头表同步失败（ASSETS_SYNC_FAILED / 400 只能同步当前已发布镜头表）。 */
    assetsFailedEmptySync?: boolean;
}

export const EMPTY_STORYBOARD_REQUEUE_CAP = 2;

export function emptyStoryboardNeedsRequeue(input: EmptyStoryboardInput): boolean {
    if (input.archived) return false;
    // 已有在跑/排队 script：正常中间态或已重排，绝不重复 reset。
    if (input.activeScript) return false;
    // draft 与 published 都必须确实是空镜头/空段；任一有产物都不是本类故障。
    if (input.draftShots > 0 || input.draftSegments > 0) return false;
    if (input.publishedShots > 0 || input.publishedSegments > 0) return false;
    // 没有任何剧本/资产/原文源：可能是真空集或废弃占位，不自动重拆（不做内容取舍）。
    if (!input.hasSourceMaterial) return false;
    // 进程内次数上限，防死循环。
    if (input.autoRequeues >= input.cap) return false;
    // 主触发：script 已 succeeded 却空稿（假成功）；备选：assets 反复撞空镜头表同步失败。
    if (input.scriptStatus !== "succeeded" && !input.assetsFailedEmptySync) return false;
    return true;
}
