import { workspaceDefaultIdentityBinding, workspaceShotTextFields, type ProductionEdit } from "@basketikun/canvas-agent/drama/production-contract";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import type { BackendDatabase } from "../db.js";
import type { ProductionRecord } from "./production.js";
import { clipPromptBasis } from "./episode-checkout.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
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
    const segments=rows(source.segments),used=new Set<string>(),writtenShots=new Set<string>(),writtenPrompts=new Set<string>(),writtenLooks=new Set<string>();
    const sceneOps=input.ops.filter(op=>op.type==="set_segment_scene_reference");
    const sceneTargets=new Set<string>();
    const lookOps=input.ops.filter(op=>op.type==="set_segment_subject_look");
    const lookBySegment=new Map<string, typeof lookOps>();
    for(const op of lookOps){
        const list=lookBySegment.get(op.segmentId)??[];list.push(op);lookBySegment.set(op.segmentId,list);
    }
    const shotsById=new Map(rows(source.shots).map(shot=>[String(shot.id),shot]));
    const subjects=rows(source.subject_registry);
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
        }else if(op.type==="set_segment_subject_look"&&op.shotLooks){
            // Look batches are explicitly scoped to visible shots and the same
            // checked initial Clip basis; never replace other pictures or a
            // pinned/offscreen selection when a default look is being changed.
            if(writingPrompts||!bases.has(op.segmentId))return reject("WORKSPACE_EDIT_SCOPE_INVALID","造型修改缺少原段基线",op.segmentId);
            const group=segments.find(segment=>segment.id===op.segmentId);
            if(!group||!Array.isArray(group.shot_ids))return reject("WORKSPACE_EDIT_BASE_CHANGED","造型所属段已变化",op.segmentId);
            for(const edit of op.shotLooks){
                const key=JSON.stringify([op.subjectId,edit.shotId]);
                if(writtenLooks.has(key)||!group.shot_ids.includes(edit.shotId))
                    return reject("WORKSPACE_EDIT_SCOPE_INVALID","造型修改重复或不属于对应段",edit.shotId);
                if(!selectedVideoArchiveDigest(db.getMediaFile(edit.storageKey)))
                    return reject("WORKSPACE_EDIT_BASE_CHANGED","新造型归档不可核实",edit.shotId);
                writtenLooks.add(key);
            }
            used.add(op.segmentId);
        }else if(op.type==="set_segment_scene_reference"&&op.sceneReferenceBasis){
            if(owner.kind!=="episode"||sceneOps.length!==input.ops.length||sceneTargets.has(op.segmentId)||!bases.has(op.segmentId)||!op.pictureBindingId)
                return reject("WORKSPACE_EDIT_SCOPE_INVALID","场景批量编辑必须使用唯一正式段及已预览图片基线",op.segmentId);
            sceneTargets.add(op.segmentId);used.add(op.segmentId);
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
        if(!live||live.nodeId!==base.nodeId||live.segmentId!==base.segmentId)
            return reject("WORKSPACE_EDIT_BASE_CHANGED","本段分镜、正文或参考已变化；整批未提交，请重新核对",id);
        const basis=clipPromptBasis(source,id,project,live.nodeId,live.clip,db);
        if(basis.basis!==base.basis)return reject("WORKSPACE_EDIT_BASE_CHANGED","本段分镜、正文或参考已变化；整批未提交，请重新核对",id);
        for(const op of lookBySegment.get(id)??[]){
            const matches=subjects.filter(subject=>subject.id===op.subjectId&&subject.kind==="character");
            if(matches.length!==1)return reject("WORKSPACE_EDIT_SCOPE_INVALID","批量造型须指定唯一正式人物主体",id);
            for(const edit of op.shotLooks??[]){
                const selected=workspaceDefaultIdentityBinding(matches[0],shotsById.get(edit.shotId));
                if(!selected.bindingId||basis.references.filter(ref=>ref.subjectId===op.subjectId&&ref.pictureBindingId===selected.bindingId&&ref.role==="character_identity"&&ref.usage==="reference"&&ref.sha256).length!==1)
                    return reject("WORKSPACE_EDIT_SCOPE_INVALID","仅允许批量替换已核实的可见默认人物图；保留独立造型及画外音",edit.shotId);
            }
        }
    }
    return {targets:used,project};
}
