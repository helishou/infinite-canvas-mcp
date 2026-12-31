import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { FolderValidationError, folderAssetRelativePath, readFolderProject, type FolderProject } from "./folder-project.js";
import { auditFolderReferences, resolveFolderReferences } from "./folder-references.js";
import { pendingFolderJournals } from "./folder-transactions.js";
import { folderContinuity } from "./folder-continuity.js";

export type DoctorFinding = {
    code:string; category:"deterministic-fix"|"agent-review"|"missing-asset"|"generation-unknown";
    severity:"error"|"warning";
    episodeId?:string; clipId?:string; assetId?:string; file?:string;
    message:string; action:string;
};

const sha = (bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");

/** Read-only engineering health check. Never deletes history, clears bindings,
 * fabricates media identity, starts generation or modifies authoring sources. */
export function doctorFolderProject(root:string) {
    const checks:Array<{name:string;ok:boolean;detail?:string}>=[];
    const findings:DoctorFinding[]=[];
    let project:FolderProject|null=null;
    try {
        project=readFolderProject(root,{includeSourceFiles:true});
        checks.push({name:"工程结构完整",ok:true});
    } catch (error) {
        const code=error instanceof FolderValidationError?error.issues[0]?.code??"PROJECT_READ_ERROR":"PROJECT_READ_ERROR";
        const message=error instanceof Error?error.message:String(error);
        checks.push({name:"工程结构完整",ok:false,detail:code});
        if(error instanceof FolderValidationError)for(const issue of error.issues)findings.push({
            code:issue.code,category:issue.code==="MEDIA_HASH_MISMATCH"||issue.code==="MISSING_FILE"||issue.code==="UNKNOWN_CLIP"?"missing-asset":"deterministic-fix",
            severity:"error",
            file:issue.path,message:issue.message,
            action:issue.code==="EDIT_RECOVERY_REQUIRED"||issue.code==="STRUCTURAL_RECOVERY_REQUIRED"?
                "先用原计划恢复未完成事务；恢复前不能判定其他资产或选片是否缺失":
                issue.code==="FOLDER_READ_CHANGED"?"其他操作正在修改工程，请重新检查；当前读取未形成完整快照":
                issue.code==="MEDIA_HASH_MISMATCH"?"确认实际媒体身份后重连，不自动覆盖或删除历史":
                "按工程格式补齐或核对报错文件；不直接删除媒体或清空绑定"});
        else findings.push({code,category:"deterministic-fix",severity:"error",message,
            action:"按工程格式核对报错文件，不直接删除媒体或清空绑定；索引失效可重建，源文件缺失需补齐"});
        appendTransactionFindings(root,checks,findings);
        return {ok:false,projectMode:"folder",checks,findings,summary:summarize(checks,findings),mediaSubmitted:false as const};
    }
    const manifest=JSON.parse(fs.readFileSync(path.join(root,"project.json"),"utf8"));
    const manifestMatches=Array.isArray(manifest.episodes)&&
        new Set(manifest.episodes).size===manifest.episodes.length&&
        manifest.episodes.length===project.project.episodes.length&&
        manifest.episodes.every((id:string,index:number)=>id===project.project.episodes[index]);
    checks.push({name:"分集身份唯一",ok:manifestMatches});
    if(!manifestMatches)findings.push({code:"EPISODE_IDENTITY_MISMATCH",category:"deterministic-fix",severity:"error",
        message:"project.json 分集列表与正式工程身份不一致",action:"核对正式分集 ID，不按集数或标题猜测"});

    const resolved=resolveFolderReferences(project);
    const referencesOk=resolved.every(row=>row.issues.length===0);
    checks.push({name:"正式镜头可解析",ok:referencesOk});
    for(const row of resolved)for(const issue of row.issues)findings.push({
        code:issue.code??"REFERENCE_ISSUE",category:"missing-asset",severity:"error",
        episodeId:row.episodeId,clipId:row.clipId,message:issue.message,
        action:"核查实际归档图片与镜头引用；缺失原始图片需补充，不擅自清空绑定"});

    let brokenAssets=0;
    for(const asset of Object.values(project.assets)){
        const dir=folderAssetRelativePath(asset);
        for(const look of Object.values(asset.looks)){
            for(const file of [look.portrait,look.fullbody,look.main,look.h3Reference].filter((v):v is string=>!!v)){
                const full=path.join(root,dir,file);
                if(!fs.existsSync(full)){brokenAssets++;findings.push({code:"MISSING_ASSET_IMAGE",category:"missing-asset",
                    severity:"error",assetId:asset.id,file:dir+"/"+file,message:asset.name+" 缺少归档图片 "+file,
                    action:"补充原始归档图片并按内容摘要核验，不伪造媒体身份"});continue;}
                const expected=path.basename(file).replace(/\.[^.]+$/,"");
                if(/^[a-f0-9]{64}$/.test(expected)&&sha(fs.readFileSync(full))!==expected){
                    brokenAssets++;findings.push({code:"ASSET_HASH_MISMATCH",category:"missing-asset",severity:"error",
                        assetId:asset.id,file:dir+"/"+file,message:asset.name+" 图片摘要与归档文件名不一致",
                        action:"确认实际图片身份后重连，不自动覆盖"});
                }
            }
        }
    }
    checks.push({name:"资产文件完整",ok:brokenAssets===0});

    let selections=0,missingMedia=0;
    for(const episodeId of project.project.episodes){
        for(const [clipId,selection] of Object.entries(project.episodes[episodeId].selections)){
            selections++;
            const full=path.join(root,selection.file);
            if(!fs.existsSync(full)){missingMedia++;findings.push({code:"MISSING_SELECTION_MEDIA",category:"missing-asset",
                severity:"error",episodeId,clipId,file:selection.file,message:"历史选片媒体文件缺失",
                action:"保留选片记录并标记，恢复原归档文件后按 SHA-256 核验"});}
        }
    }
    checks.push({name:"历史视频可访问",ok:missingMedia===0,detail:selections+" 条选片"});

    appendTransactionFindings(root,checks,findings);
    let unreviewedBoundary=0;
    for(const episodeId of project.project.episodes)unreviewedBoundary+=folderContinuity(project,episodeId).rows.filter(row=>row.status==="unreviewed").length;
    if(unreviewedBoundary)findings.push({code:"UNREVIEWED_BOUNDARY",category:"agent-review",severity:"warning",
        message:unreviewedBoundary+" 处连续性边界未复核",action:"由 Agent 结合镜头正文与选片复核，不自动改写"});
    for(const episodeId of project.project.episodes){
        const audit=auditFolderReferences(project,episodeId);
        for(const item of audit.issues)findings.push({code:"REFERENCE_AUDIT",category:"agent-review",
            severity:"warning",episodeId,clipId:item.clipId,message:item.message,
            action:"Agent 查看实际图片与正文后决定，禁止为了让检查全绿而清空绑定"});
    }
    return {ok:findings.every(f=>f.severity!=="error"),projectMode:"folder",projectId:project.project.id,
        title:project.project.title,episodes:project.project.episodes.length,
        assets:Object.keys(project.assets).length,clips:resolved.length,selections,
        checks,findings,summary:summarize(checks,findings),mediaSubmitted:false as const};
}

function appendTransactionFindings(root:string,checks:Array<{name:string;ok:boolean;detail?:string}>,findings:DoctorFinding[]) {
    let pending:string[]=[];
    const txDir=path.join(root,".canvas","transactions");
    if(!fs.existsSync(txDir))checks.push({name:"无未完成文件事务",ok:true});
    else try{pending=pendingFolderJournals(root);checks.push({name:"无未完成文件事务",ok:pending.length===0});}catch{
        checks.push({name:"无未完成文件事务",ok:false,detail:"TRANSACTION_DIR_UNSAFE"});
        findings.push({code:"TRANSACTION_DIR_UNSAFE",category:"deterministic-fix",severity:"error",
            message:"事务目录不可信或含符号链接",action:"核查 .canvas/transactions 目录，不删除源工程文件"});
        return;
    }
    for(const planId of pending)findings.push({code:"PENDING_TRANSACTION",category:"deterministic-fix",severity:"warning",
        message:"存在未完成的多文件编辑事务 "+planId,
        action:"以同一份 preview 计划重跑 edit apply 恢复，或使用对应回执核对；不要手工删改半套绑定"});
}
function summarize(checks:Array<{name:string;ok:boolean}>,findings:DoctorFinding[]) {
    return {passedChecks:checks.filter(check=>check.ok).length,totalChecks:checks.length,
        deterministicFix:findings.filter(f=>f.category==="deterministic-fix").length,
        agentReview:findings.filter(f=>f.category==="agent-review").length,
        missingAsset:findings.filter(f=>f.category==="missing-asset").length,
        generationUnknown:findings.filter(f=>f.category==="generation-unknown").length};
}
