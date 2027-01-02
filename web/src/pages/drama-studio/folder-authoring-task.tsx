import {App,Button,Input,Modal} from "antd";
import type {FolderSnapshot} from "@/services/folder-project-api";

export type FolderAuthoringAction = "adapt"|"assets"|"prompt"|"discuss";
export type FolderAuthoringScope={action:FolderAuthoringAction;episodeId?:string;clipIds?:readonly string[];focus?:string};
const titles={adapt:"剧本与分镜改编",assets:"提取人物、场景和道具",prompt:"撰写视频提示词",discuss:"导演讨论"} as const;

export function folderAuthoringTask(snapshot:FolderSnapshot,scope:FolderAuthoringScope){
    const {action,episodeId,focus}=scope;
    const ids=[...new Set(scope.clipIds??[])];
    const episode=episodeId&&snapshot.project.episodes.includes(episodeId)?snapshot.episodes[episodeId]:undefined;
    if(episodeId&&!episode||action!=="assets"&&!episode)throw Error("分集已不在当前工程，请刷新");
    if(episode?.archivedAt&&action!=="discuss")throw Error("分集已归档，请先取消归档");
    if(action==="prompt"&&(!ids.length||ids.some(id=>!episode!.scenes.some(scene=>episode!.sceneRecords[scene].clips.some(clip=>clip.id===id)))))throw Error("选中的段落已变化，请重新选择");
    if(action!=="prompt"&&ids.length)throw Error("此创作操作不接收段落范围");
    const path=JSON.stringify(snapshot.directory), ep=episodeId?JSON.stringify(episodeId):"";
    const target=episode?{episodeId,episodeTitle:episode.title,clipIds:ids}:{episodeIds:snapshot.project.episodes.filter(id=>!snapshot.episodes[id]?.archivedAt)};
    const goal=action==="adapt"?"基于当前分集的正式原文和导演规则改编剧本及镜头；尽量复用已有稳定镜头、资产和可用选片，涉及结构改变先列出影响再做明确的正式编辑。":
        action==="assets"?"读取指定范围现有原文与分镜，复用已有角色/场景/道具身份和造型，登记确实缺少的资产描述；不猜测同名实体、不生成图片。":
        action==="prompt"?"仅撰写指定 Clip 的正式视频提示词，结合现有镜头、对白、实际参考图及拍摄规则；保留其他段、原文对白、选片和历史。":
        "检查指定分集和问题，给出基于实际素材的导演判断；未要求修改时只提供建议。";
    return {title:titles[action],text:[
        "在当前 Agent 中处理以下无限画布文件工程任务。无需启动其他 Agent、后台文字模型或媒体生成。",
        "工程目录："+path,
        "工程身份："+JSON.stringify({projectId:snapshot.project.id,projectTitle:snapshot.project.title,revision:snapshot.revision,...target}),
        "任务："+goal,
        ...(focus?["创作重点："+focus]:[]),
        "先读取工程根目录 AGENTS.md，核对当前 project.json 的工程 ID 及稳定目标 ID，确认文件所在机器和目录确实可访问。以下路径为 JSON 字符串，请先解码，再根据所在 Shell 正确引用参数。",
        "使用 canvas capabilities "+path+" 与 canvas project inspect "+path+(ep?" --episode "+ep:"")+" 获取正式操作入口和上下文。",
        ...(ep?["按需用 canvas storyboard context "+path+" --episode "+ep+(ids.length?" --clips "+JSON.stringify(ids.join(",")):"")+" 查看导演规则、镜头和引用。"]:[]),
        "修改只走正式文件工程及可恢复编辑入口；需要批量修改时先预览，再使用 edit apply --edit-only；禁止直接修改 SQLite、关联旧数据库剧目、删除或覆盖历史媒体、重发无变化的正文。",
        "完成后用 canvas project doctor "+path+" 核验结构与引用；报告实际修改范围和不能证明的事项。仅执行创作编辑，不提交生成。"
    ].join("\n")};
}

/** Explicit handoff: copy a scoped current-Agent task, never silently start a
 * text model, claim authoring success, or route a folder ID into the old DB. */
export function FolderAuthoringTaskDialog({task,onClose,onRefresh}:{task:ReturnType<typeof folderAuthoringTask>|null;onClose:()=>void;onRefresh:()=>Promise<void>}){
    const {message}=App.useApp();
    return <Modal open={!!task} title={task?.title} onCancel={onClose} footer={<>
        <Button onClick={onClose}>关闭</Button>
        <Button onClick={()=>void onRefresh().then(onClose).catch(error=>message.error(String(error)))}>刷新工程</Button>
        <Button type="primary" onClick={()=>void navigator.clipboard.writeText(task!.text).then(()=>message.success("已复制创作任务")).catch(()=>message.warning("请手动复制任务正文"))}>复制任务给当前 Agent</Button>
    </>} width={760}>
        {task&&<div data-folder-authoring-task><p className="mb-3 text-xs text-muted-foreground">复制给正在使用的 Agent，在正式文件工程完成创作后刷新。此处只准备任务，不会启动后台模型或修改文件。</p>
            <Input.TextArea value={task.text} readOnly autoSize={{minRows:9,maxRows:18}} aria-label="正式创作任务"/></div>}
    </Modal>;
}
