import { workspaceShotTextFields, type ProductionEdit } from "@basketikun/canvas-agent/drama/production-contract";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import type { BackendDatabase } from "../db.js";
import type { ProductionRecord } from "./production.js";
import { clipPromptBasis } from "./episode-checkout.js";
import { segmentExecutionIndex } from "./segment-execution.js";

const rows=(value:unknown):Record<string,any>[]=>Array.isArray(value)?value:[];
/** The authoring transaction validates all initial Clip baselines before any source or
 * canvas write. No global canvas revision locks, and no second production truth. */
export function validateWorkspaceEdit(db:BackendDatabase,record:ProductionRecord,owner:{kind:"episode"|"canvas";id:string},canvasId:string|null|undefined,input:ProductionEdit) {
    const reject=(code:string,message:string,targetId?:string):never=>{throw new ProductionValidationError([{code,path:"request.workspaceClipBases",severity:"error",targetId,message}]);};
    const source=record.draft.director?.source,project=canvasId?db.getCanvasProject(canvasId):null;
    if(!source||!project||input.editOnly!==true)return reject("WORKSPACE_EDIT_SCOPE_INVALID","工作区缺少正式源稿或画布");
    const bases=new Map(input.workspaceClipBases!.map(base=>[base.targetId,base]));
    if(bases.size!==input.workspaceClipBases!.length)return reject("WORKSPACE_EDIT_SCOPE_INVALID","工作区基线重复");
    const targets=segmentExecutionIndex(project.nodes,owner,{targetIds:new Set(bases.keys())});
    const segments=rows(source.segments),used=new Set<string>(),writtenShots=new Set<string>(),writtenPrompts=new Set<string>();
    let writingPrompts=false;
    for(const op of input.ops){
        if(op.type==="patch_director_source"&&op.entity==="shot"&&op.id){
            if(writingPrompts||writtenShots.has(op.id)||!Object.keys(op.patch).length||
                Object.entries(op.patch).some(([k,v])=>!(workspaceShotTextFields as readonly string[]).includes(k)||typeof v!=="string"))
                return reject("WORKSPACE_EDIT_SCOPE_INVALID","只允许一次修改现有镜头的文本字段，请把完整段提示词放在最后",op.id);
            writtenShots.add(op.id);
            const shots=rows(source.shots).filter(shot=>shot.id===op.id);
            if(shots.length!==1)return reject("WORKSPACE_EDIT_BASE_CHANGED","镜头不存在或身份不唯一，请重新导出",op.id);
            if(Object.keys(op.patch).some(key=>shots[0][key]!==undefined&&typeof shots[0][key]!=="string"))
                return reject("WORKSPACE_EDIT_SCOPE_INVALID","结构化镜头字段不能由文本文件替换",op.id);
            const clips=segments.filter(segment=>Array.isArray(segment.shot_ids)&&segment.shot_ids.includes(op.id));
            if(clips.length!==1||!bases.has(String(clips[0].id)))return reject("WORKSPACE_EDIT_BASE_CHANGED","镜头所属 Clip 已变化，请重新导出",op.id);
            used.add(String(clips[0].id));
        }else if(op.type==="set_director_clip_prompt"){
            writingPrompts=true;
            const matches=[...bases.values()].filter(base=>base.nodeId===op.nodeId&&base.segmentId===op.segmentId&&base.basis===op.expectedPromptBasis);
            if(matches.length!==1||op.shotId||typeof op.prompt!=="string"||op.replacements||writtenPrompts.has(matches[0].targetId))
                return reject("WORKSPACE_EDIT_SCOPE_INVALID","完整正文必须使用唯一的原 Clip 基线");
            writtenPrompts.add(matches[0].targetId);used.add(matches[0].targetId);
        }else return reject("WORKSPACE_EDIT_SCOPE_INVALID","不支持的工作区写操作");
    }
    if(used.size!==bases.size)return reject("WORKSPACE_EDIT_SCOPE_INVALID","每个基线必须对应本次修改");
    for(const [id,base] of bases){
        const live=targets.byTarget.get(id);
        if(!live||live.nodeId!==base.nodeId||live.segmentId!==base.segmentId||clipPromptBasis(source,id,project,live.nodeId,live.clip,db).basis!==base.basis)
            return reject("WORKSPACE_EDIT_BASE_CHANGED","本段分镜、正文或参考已变化；整批未提交，请重新核对",id);
    }
    return used;
}
