import type { AgentCreativeLaunch } from "@/stores/use-agent-store";
import type { AgentSkillSummary } from "@/services/api/canvas-agent";

/** 当前创作入口使用的项目导演助手技能名（仓库内技能）。 */
export const DIRECTOR_ASSISTANT_SKILL_NAME = "director-assistant";

/**
 * 旧版 Acheng 导演技能名。仅用于只读识别历史会话消息里保存的 skill 绑定，
 * 不再用于查找、加载技能或阻断发送。
 */
export const LEGACY_DIRECTOR_SKILL_NAME = "acheng-director";

export const DIRECTOR_ASSISTANT_LANGUAGE_RULE = "制作语言遵循当前激活导演助手 Skill 的‘制作内容语言’约定：新增和用户明确修改的描述性原字段直接使用中文，包括 prompt_description、state_description 和台账状态正文，人和编译器共用同一份源内容，不另维护英文正文与中文显示副本。技术字段键、稳定 ID、枚举及确认对白保持合同值和原文；最终模型请求由编译器适配。";

/** 历史消息中的旧导演技能绑定识别；只读，不触发技能加载或强制选择。 */
export function isLegacyDirectorSkillName(name: string | null | undefined): boolean {
    return name === LEGACY_DIRECTOR_SKILL_NAME;
}

/**
 * 查找 repo 范围且已启用的导演助手技能。
 * 仅供给需要显式识别该技能的界面/测试使用；创作发送链路不再把它作为硬闸门。
 */
export function findProjectDirectorAssistantSkill(skills: readonly AgentSkillSummary[]) {
    return skills.find(skill => skill.name === DIRECTOR_ASSISTANT_SKILL_NAME && skill.scope === "repo" && skill.enabled) || null;
}

export function creativeLaunchPrompt(launch: Pick<AgentCreativeLaunch, "id" | "mode" | "text">) {
    const kind = launch.mode === "drama" ? "剧目创作" : "资产创作";
    const module = launch.mode === "drama" ? "story" : "assets";
    const planning = launch.mode === "drama" ? "剧目创作使用新版制作台：先讨论并保存全剧大纲、制作要求、分镜图生成或跳过的选择，以及角色／服装、场景、道具、风格图、分镜／关键帧各类别的图片模型、视频模型和成片画幅。跳过分镜图时不要求配置关键帧图片模型，但仍要保留文字镜头表。创建剧目后使用 site_navigate({path:\"/drama-studio?dramaId=<真实剧目 ID>\"}) 打开新版制作台。作品资料在「设置 → 作品」修改，章节和分镜在「制作」处理。只有用户明确选择某一集、开始本集制作时，才准备绑定画布并执行下文的分集制作导航。不要因创建剧目、讨论大纲或修改参数自动打开画布；不要把自由画布转成制作 SOP 项目。\n" : "";
    return `【制作中心创意入口：${kind}】
请以项目 Skill $director-assistant（director-assistant 导演助手）的创作方法主导创作。处理画布对象时再读取项目适配 Skill canvas-video-production-sop：它只负责 Backend 正式数据、原生 MCP 执行、参考绑定和媒体归档，不取代导演助手的创作权属。${DIRECTOR_ASSISTANT_LANGUAGE_RULE}
当前制作 workId=${launch.id}；在同一制作会话的各模块间保持此 workId，用户明确开始另一份制作时才更换。
${planning}视频制作启动确认项（细则见 SKILL「视频制作启动确认」；不交付视频的纯资产包跳过，剧目规划已保存的选择优先沿用、不重复询问）：在故事拆解、资产提示词或分镜开始前，先读正式 settings；成片画幅与分镜图模式没有正式确认值时先与用户确认，再经 set_settings 保存并回读 revision。画幅沿用画布配置时写 {videoAspectRatio:null,videoAspectRatioConfirmed:true}，不得只记在聊天或猜成 16:9；storyboardImageMode 须显式选定 generate 或 skip。
用户确认制作对象并创建/选定对应项目或剧目分集后，保存 source.brief 与制作记录，并通过 set_settings 写入已确认的画幅与分镜图选择；随后写入 workflow.currentWork={workId:"${launch.id}",module:"${launch.mode === "drama" ? "story" : "assets"}",action:"author",inputRevision:<刚回读的 revision>} 并登记当前 Agent thread。回读 Backend 正式 readiness.presentation 后，使用结构化 site_navigate({production:{kind:"episode",id:<真实对象 ID>,workId:"${launch.id}"}}) 进入对应制作画布（每集一张制作画布，剧目另有共享资产画布；无节点时在对象面板编辑，需要节点时通过 production_prepare_targets 准备，准备和跟随不授权媒体生成）；不可凭聊天内容自行拼路由，画布不是制作记录的另一份真值。
除非用户明确要求媒体生产，本请求只授权澄清、创作、源稿修订和编译，不提交图片或视频任务。
用户的创意：
${launch.text}`;
}
