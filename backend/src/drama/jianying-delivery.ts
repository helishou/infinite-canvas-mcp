/**
 * Delivery snapshots live alongside the canonical Jianying plan, never in the
 * editable draft. Comparison is by exact delivered bytes and formal target ID.
 * A receipt records what Backend finished exporting, not editor adoption.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import type { BackendDatabase } from "../db.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import {
    JianyingExportBlockedError, JianyingRevisionConflictError, JianyingZipWriter,
    safeDraftName, type JianyingCaption, type JianyingExportMedia, type JianyingExportPlan,
} from "./jianying-export.js";

const stable = (value: unknown): string => Array.isArray(value) ? "[" + value.map(stable).join(",") + "]"
    : value !== null && typeof value === "object"
        ? "{" + Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0)
            .map(([k,v])=>JSON.stringify(k)+":"+stable(v)).join(",") + "}" : JSON.stringify(value);
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const fingerprint = (data: unknown) => sha(stable(data));
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().min(1).max(300);
const filenameSchema = z.string().min(1).max(300).refine(name => !/[\\/:*?"<>|\x00-\x1f]/.test(name) && name !== "." && name !== "..", "invalid filename");
const deliveryIdSchema = z.string().regex(/^delivery-[a-f0-9-]{36}$/);
const modeSchema = z.enum(["zip","local_import","incremental"]);
const descriptorSchema = z.object({
    targetId:idSchema,
    order:z.number().int().min(1),
    storageKey:idSchema,
    sha256:digestSchema,
    bytes:z.number().int().positive(),
    archivedSha256:digestSchema.nullable(),
    durationMs:z.number().int().positive(),
    durationEstimated:z.boolean(),
    startMs:z.number().int().nonnegative(),
    filename:filenameSchema,
    shotIds:z.array(idSchema).min(1).max(10000),
    inputOutdated:z.boolean(),
    subtitleHash:digestSchema.nullable(),
    localSubtitleHash:digestSchema.nullable(),
    // Relative path always generated internally. For incremental deliveries,
    // unchanged media point to the previous actual package that held bytes.
    material:z.object({deliveryId:deliveryIdSchema, filename:filenameSchema}).strict(),
}).strict();
const cueSchema=z.object({text:z.string().min(1).max(100000),startUs:z.number().int().nonnegative(),durationUs:z.number().int().positive()}).strict();
const manifestSchema=z.object({
    contract:z.literal("jianying-delivery-v1"),
    deliveryId:deliveryIdSchema,
    episodeId:idSchema,
    productionRevision:z.number().int().nonnegative(),
    planRevision:digestSchema,
    mode:modeSchema,
    baselineId:deliveryIdSchema.nullable(),
    createdAt:z.string().datetime(),
    clips:z.array(descriptorSchema).max(10000),
    sourceTargetIds:z.array(idSchema).max(10000),
    sourceComplete:z.boolean(),
    captionsEnabled:z.boolean(),
    subtitleHash:digestSchema.nullable(),
    captions:z.array(cueSchema).max(100000),
    manifestHash:digestSchema,
}).strict();

export type JianyingDeliveryManifest = z.infer<typeof manifestSchema>;
export type JianyingDeliveredClip = z.infer<typeof descriptorSchema>;
export type JianyingDeliveryMode = z.infer<typeof modeSchema>;
export type JianyingDeliveryChange = {
    targetId:string; kind:"added"|"removed"|"unavailable"|"video_replaced"|"unchanged";
    previous:JianyingDeliveredClip|null; current:JianyingDeliveredClip|null;
    durationDeltaMs:number|null; reordered:boolean; timelineShiftMs:number|null;
    subtitleChanged:boolean; localSubtitleChanged:boolean; inputOutdated:boolean;
    material:"new"|"reuse"|"none"; mappedTargetIds:string[]; warnings:string[];
};
export type JianyingDeliveryComparison = {
    plan:JianyingExportPlan;
    manifest:JianyingDeliveryManifest;
    baseline:JianyingDeliveryManifest|null;
    revision:string;
    changes:JianyingDeliveryChange[];
    media: Array<JianyingExportMedia & { outputPath:string }>;
    subtitleFiles:Record<string,string>;
    subtitleChanged:boolean;
    addedMediaBytes:number;
    warnings:string[];
    summary:{newClips:number;removedClips:number;unavailableClips:number;replacedClips:number;unchangedClips:number;subtitleOnlyClips:number;reorderedClips:number;newVideoFiles:number};
};

function blocked(message:string, code="JIANYING_DELIVERY_INVALID", details: Record<string,unknown> = {}):never {
    throw new JianyingExportBlockedError(message,code,details);
}
function validateManifestSemantics(manifest: JianyingDeliveryManifest) {
    const {clips,sourceTargetIds}=manifest;
    const ids=new Set(sourceTargetIds);
    if (ids.size!==sourceTargetIds.length || new Set(clips.map(clip=>clip.targetId)).size!==clips.length ||
        new Set(clips.map(clip=>clip.filename.toLowerCase())).size!==clips.length ||
        clips.some(clip=>!ids.has(clip.targetId))) blocked("交付清单段身份存在重复或缺失");
    let cursor=0;
    for (const [i,clip] of clips.entries()) {
        if (clip.order!==sourceTargetIds.indexOf(clip.targetId)+1 || clip.startMs!==cursor ||
            (i && clips[i-1].order>=clip.order) ||
            (clip.archivedSha256!==null&&clip.archivedSha256!==clip.sha256) ||
            new Set(clip.shotIds).size!==clip.shotIds.length ||
            !manifest.captionsEnabled&&(clip.subtitleHash!==null||clip.localSubtitleHash!==null))
            blocked("交付清单时间线或媒体证据不一致");
        cursor+=clip.durationMs;
    }
    if ((manifest.mode==="incremental") !== Boolean(manifest.baselineId) ||
        (!manifest.captionsEnabled && (manifest.subtitleHash!==null||manifest.captions.length)) ||
        manifest.captions.some(cue=>cue.startUs+cue.durationUs>cursor*1000)) blocked("交付清单字幕或上次交付信息不一致");
    const {manifestHash,...payload}=manifest;
    if(fingerprint(payload)!==manifestHash)blocked("交付清单摘要不匹配，请重新选取原始 manifest");
    return manifest;
}

/** Older pre-delivery manifests lack stable episode ownership and must never be
 * interpreted as a previous full delivery. Wrapped ZIP manifest is accepted. */
export function parseJianyingDeliveryManifest(raw:unknown, episodeId:string):JianyingDeliveryManifest {
    const obj=raw&&typeof raw==="object"&&!Array.isArray(raw)?raw as Record<string,unknown>:null;
    if(!obj)blocked("缺少有效交付清单");
    const result=manifestSchema.safeParse(obj.delivery ?? obj);
    if(!result.success)blocked("不支持此交付清单或缺少精确媒体证据，请先完整交付一次");
    if(result.data.episodeId!==episodeId)blocked("上次交付属于其他分集，不能按片段名称跨集匹配");
    return validateManifestSemantics(result.data);
}

/** Read only existing records with matching stable scope. Never store a preview
 * or an externally supplied baseline as a successful Backend receipt. */
function receiptScope(episodeId:string){return "jianying-delivery:"+episodeId;}
function receiptId(episodeId:string,id:string){return "jianying-delivery:"+fingerprint([episodeId,id]);}
export function recordJianyingDelivery(db:BackendDatabase, manifest:JianyingDeliveryManifest,mode:JianyingDeliveryMode=manifest.mode,details?:{name?:string;draftId?:string;deliveryVersion?:number}) {
    const parsed=parseJianyingDeliveryManifest(manifest,manifest.episodeId);
    if(parsed.mode!==mode)blocked("交付方式与已完成清单不一致");
    // Persist an immutable receipt. Repeated finish notifications replay exactly.
    const owner=receiptScope(parsed.episodeId), key=receiptId(parsed.episodeId,parsed.deliveryId);
    const hash=db.getOperationReceiptHash(key,owner);
    const existing=hash?getJianyingDelivery(db, parsed.episodeId, parsed.deliveryId):null;
    if(hash && (hash!==parsed.manifestHash||!existing))blocked("交付 ID 已被不同清单使用");
    if(!hash)db.putOperationReceipt(key,owner,parsed.manifestHash,{manifest:parsed, mode, completedAt:new Date().toISOString(),
        ...(details&&{details:{name:details.name,draftId:details.draftId,deliveryVersion:details.deliveryVersion}})});
    return parsed;
}
export function getJianyingDelivery(db:BackendDatabase,episodeId:string,deliveryId:string):JianyingDeliveryManifest|null{
    if(!deliveryIdSchema.safeParse(deliveryId).success)return null;
    const owner=receiptScope(episodeId), key=receiptId(episodeId,deliveryId);
    const hash=db.getOperationReceiptHash(key,owner);
    if(!hash)return null;
    const row=db.getOperationReceipt(key,owner,hash);
    if(!row?.manifest)return null;
    try{const manifest=parseJianyingDeliveryManifest(row.manifest,episodeId);return manifest.deliveryId===deliveryId&&manifest.manifestHash===hash?manifest:null;}catch{return null;}
}
export function listJianyingDeliveries(db:BackendDatabase,episodeId:string,limit=50) {
    const count=Number.isSafeInteger(limit)?Math.max(1,Math.min(200,limit)):50;
    const rows=db.db.prepare("SELECT receipt_json,request_hash FROM drama_operation_receipts WHERE scope=? ORDER BY created_at DESC,rowid DESC LIMIT ?")
        .all(receiptScope(episodeId),count) as Array<{receipt_json:string;request_hash:string}>;
    return rows.flatMap(row=>{
        try{
            const stored=JSON.parse(row.receipt_json);
            const manifest=parseJianyingDeliveryManifest(stored.manifest,episodeId);
            if(manifest.manifestHash!==row.request_hash || !stored.completedAt)return [];
            return [{deliveryId:manifest.deliveryId,episodeId,productionRevision:manifest.productionRevision,createdAt:manifest.createdAt,
                completedAt:String(stored.completedAt),mode:manifest.mode,baselineId:manifest.baselineId,manifestHash:manifest.manifestHash,
                clips:manifest.clips.length,mediaBytes:manifest.clips.reduce((sum,c)=>sum+c.bytes,0),captions:manifest.captions.length,
                ...(stored.details&&{details:stored.details}),status:"exported" as const}];
        } catch{return [];}
    });
}

type CaptionPlan=JianyingExportPlan & {captions?:JianyingCaption[];subtitleByClip?:Record<string,JianyingCaption[]>};
function srtFallback(srt:string):JianyingCaption[] {
    // The fallback reads canonical rendered SRT, never source prose. Used only
    // for an older canonical plan. Bad cues fail closed, not a zero-subtitle claim.
    const time=(str:string)=>{
        const m=str.match(/^(\d+):(\d{2}):(\d{2}),(\d{3})$/);
        if(!m)return NaN;
        const [,h,min,s,ms]=m;
        return (+h*3600000+ +min*60000+ +s*1000+ +ms)*1000;
    };
    return srt.trim()?srt.trim().replace(/\r\n/g,"\n").split(/\n\n+/).map(block=>{
        const lines=block.split("\n");
        const [start,end]=(lines[1]??"").split(" --> ").map(time), text=lines.slice(2).join("\n");
        if(!(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&end>start&&text.trim()))blocked("导出计划字幕时间无法核对");
        return {text,startUs:start,durationUs:end-start};
    }):[];
}

function clippedCues(cues:readonly JianyingCaption[],startMs:number,durationMs:number,local:boolean) {
    const start=startMs*1000,end=start+durationMs*1000;
    return cues.flatMap(cue=>{
        const from=Math.max(start,cue.startUs),to=Math.min(end,cue.startUs+cue.durationUs);
        return to>from?[{text:cue.text,startUs:from-(local?start:0),durationUs:to-from}]:[];
    });
}
const captionDigest=(cues:readonly JianyingCaption[])=>fingerprint(cues);
function pinMedia(media:JianyingExportMedia) {
    let bytes:number;
    try{const s=fs.statSync(media.filePath);if(!s.isFile())throw Error();bytes=s.size;}catch{ return blocked("交付媒体不可读取","JIANYING_MEDIA_CHANGED",{targetId:media.targetId}); }
    const pinned = media as JianyingExportMedia & {archivedSha256?:string|null};
    const expected=media.sha256?.toLowerCase()||"";
    const archived=pinned.archivedSha256===undefined?expected||null:pinned.archivedSha256;
    if(archived!==null&&archived!==expected)blocked("媒体历史归档摘要与当前证据不一致","JIANYING_MEDIA_CHANGED",{targetId:media.targetId});
    if(expected&&!digestSchema.safeParse(expected).success)blocked("媒体归档摘要格式异常","JIANYING_MEDIA_CHANGED",{targetId:media.targetId});
    const actual=selectedVideoArchiveDigest({filePath:media.filePath,sha256:expected||undefined});
    if(!actual||bytes!==media.bytes)blocked("媒体归档内容发生变化，请重新核对","JIANYING_MEDIA_CHANGED",{targetId:media.targetId});
    return {...media,sha256:actual,archivedSha256:archived};
}

export type JianyingDeliveryScope={
    episodeId:string;productionRevision:number;
    /** The full formal target order, including missing media. Required for safe
     * distinction between deletion and unavailable media when clips are missing. */
    sourceTargetIds?:string[];
    captions?:boolean;baseline?:unknown;deliveryId?:string;mode?:JianyingDeliveryMode;
    expectedRevision?:string;now?:Date;
};

/** Compute public delivery data plus a private byte-pinned canonical export
 * plan. Never write to disk, submit generation, or persist on preview. */
export function prepareJianyingDelivery(plan:CaptionPlan,scope:JianyingDeliveryScope):JianyingDeliveryComparison {
    const baseline=scope.baseline==null?null:parseJianyingDeliveryManifest(scope.baseline,scope.episodeId);
    const mode=scope.mode??(baseline?"incremental":"zip");
    if((mode==="incremental")!==Boolean(baseline))blocked("增量交付必须选择上次正式交付清单");
    const deliveryId=scope.deliveryId??"delivery-"+randomUUID();
    if(!deliveryIdSchema.safeParse(deliveryId).success || deliveryId===baseline?.deliveryId)blocked("新交付必须使用新的独立 ID");
    const captionsEnabled=scope.captions!==false && (scope.captions===true||!!plan.draft.srt||!!Object.keys(plan.subtitleFiles).length);
    const captions=captionsEnabled?(plan.captions??srtFallback(plan.draft.srt)):[];
    if(captions.length!==plan.captionCount)blocked("字幕统计与实际交付字幕不一致");
    const sourceComplete=!!scope.sourceTargetIds || plan.preview.missingSegments===0;
    const targetIds=[...(scope.sourceTargetIds??plan.media.map(item=>String(item.targetId??"")))];
    if(scope.sourceTargetIds&&targetIds.length!==plan.preview.totalSegments)blocked("交付计划与正式分段全集不一致");
    const orderById=new Map(targetIds.map((id,index)=>[id,index+1]));
    const previousById=new Map(baseline?.clips.map(c=>[c.targetId,c])??[]);
    if(targetIds.some(id=>!id)||new Set(targetIds).size!==targetIds.length)blocked("正式段 ID 缺失或不唯一");
    const pinned=plan.media.map(pinMedia);
    const refs=new Map<string,{deliveryId:string;filename:string}>();
    if(baseline)for(const clip of baseline.clips)if(!refs.has(clip.sha256))refs.set(clip.sha256,clip.material);
    const newMedia=new Map<string,JianyingExportMedia & {outputPath:string}>();
    let cursor=0;
    const clips:JianyingDeliveredClip[]=pinned.map(item=>{
        const targetId=String(item.targetId??"");
        const order=orderById.get(targetId);
        if(!targetId||!order||!Array.isArray(item.shotIds)||!item.shotIds.length||!Number.isSafeInteger(item.durationMs)||!(item.durationMs!>0))blocked("交付段缺少正式身份或实测/计划时间");
        // The internal name was already sanitized by the canonical plan.
        const filename=filenameSchema.safeParse(item.fileName);
        if(!filename.success)blocked("交付文件名不安全");
        const startMs=cursor,durationMs=item.durationMs!;
        cursor+=durationMs;
        const old=previousById.get(targetId);
        let material=old?.sha256===item.sha256?old.material:refs.get(item.sha256);
        if(!material||mode!=="incremental"){
            material={deliveryId,filename:item.fileName};
            if(mode==="incremental"){
                refs.set(item.sha256,material);
                newMedia.set(item.sha256,{...item,outputPath:"materials/"+item.fileName});
            }else newMedia.set(item.sha256,{...item,outputPath:item.path});
        }
        return {targetId,order,storageKey:item.storageKey,sha256:item.sha256,bytes:item.bytes,archivedSha256:item.archivedSha256,
            durationMs,durationEstimated:!!item.durationEstimated,startMs,filename:item.fileName,shotIds:[...item.shotIds],
            inputOutdated:!!item.stale,
            subtitleHash:captionsEnabled?captionDigest(clippedCues(captions,startMs,durationMs,false)):null,
            localSubtitleHash:captionsEnabled?captionDigest(plan.subtitleByClip ? plan.subtitleByClip[targetId]??[] : clippedCues(captions,startMs,durationMs,true)):null,material};
    });
    const payload:Omit<JianyingDeliveryManifest,"manifestHash">={
        contract:"jianying-delivery-v1",deliveryId,episodeId:scope.episodeId,productionRevision:scope.productionRevision,
        planRevision:plan.preview.revision,mode,baselineId:baseline?.deliveryId??null,createdAt:(scope.now??new Date()).toISOString(),
        clips,sourceTargetIds:targetIds,sourceComplete,captionsEnabled,
        subtitleHash:captionsEnabled?sha(plan.draft.srt):null,captions,
    };
    const manifest=parseJianyingDeliveryManifest({...payload,manifestHash:fingerprint(payload)},scope.episodeId);
    const before=previousById,after=new Map(clips.map(c=>[c.targetId,c]));
    const all=[...targetIds,...[...before.keys()].filter(id=>!targetIds.includes(id))];
    const changes:JianyingDeliveryChange[]=all.flatMap(targetId=>{
        const previous=before.get(targetId)??null,current=after.get(targetId)??null;
        if(!previous&&!current)return [];
        const kind:JianyingDeliveryChange["kind"]=!current?(targetIds.includes(targetId)||!sourceComplete?"unavailable":"removed"):
            !previous?"added":previous.sha256!==current.sha256?"video_replaced":"unchanged";
        const durationDeltaMs=previous&&current?current.durationMs-previous.durationMs:null;
        const timelineShiftMs=previous&&current?current.startMs-previous.startMs:null;
        const reordered=!!previous&&!!current&&previous.order!==current.order;
        const subtitleChanged=Boolean(previous&&current&&previous.subtitleHash!==current.subtitleHash);
        const localSubtitleChanged=Boolean(previous&&current&&previous.localSubtitleHash!==current.localSubtitleHash);
        const changedShots=previous&&current&&fingerprint(previous.shotIds)!==fingerprint(current.shotIds);
        const warnings:string[]=[];
        if(kind==="video_replaced")warnings.push("替换后核对人工剪辑入出点、变速、关键帧及转场；即使时长相同也需预览");
        if(kind==="removed")warnings.push("正式稿已移除本段；仅建议在剪映人工检查，不自动删除旧素材");
        if(kind==="unavailable")warnings.push("当前无可核验选片或段全集不明，保留旧素材，不能当作已删除");
        if(durationDeltaMs!==null&&durationDeltaMs!==0)warnings.push("素材时长发生变化，核对剪辑出点、后续字幕与转场");
        if(reordered||timelineShiftMs)warnings.push("原顺序或时间线位置有变化；请核对精剪时间线");
        if(changedShots)warnings.push("正式镜头归属变化；请手工核对拆分/合并后的映射");
        if(current?.durationEstimated)warnings.push("当前素材时长不是实测值，请实际播放核对");
        if(current?.inputOutdated)warnings.push("现有视频仍来自旧输入，本次不触发重新生成");
        const comparison=kind==="removed"||kind==="unavailable"?clips:kind==="added"?baseline?.clips??[]:[];
        // Stable shot IDs are evidence for candidate split/merge relationships,
        // not proof of identical timing or safe automated editorial replacement.
        const sourceShots=new Set((previous??current)?.shotIds??[]);
        const mappedTargetIds=comparison.filter(c=>c.targetId!==targetId&&c.shotIds.some(id=>sourceShots.has(id))).map(c=>c.targetId);
        if(mappedTargetIds.length)warnings.push("镜头 ID 有交集，候选拆分/合并关系需人工确认");
        return [{targetId,kind,previous,current,durationDeltaMs,timelineShiftMs,reordered,subtitleChanged,localSubtitleChanged,
            inputOutdated:current?.inputOutdated??false,material:!current?"none":current.material.deliveryId===deliveryId?"new":"reuse",mappedTargetIds,warnings}];
    });
    const subtitleChanged=!!baseline && baseline.subtitleHash!==manifest.subtitleHash;
    const subtitleFiles=subtitleChanged?{...plan.subtitleFiles}:Object.create(null) as Record<string,string>;
    const warnings=[...plan.preview.warnings,...plan.warnings];
    if(!sourceComplete)warnings.push("正式分段范围不完整，旧段缺失只作为待核对，不能推断删除");
    if(baseline)warnings.push("比较只表示两个交付快照之间的差异；不表示剪映已采用上次素材，不覆盖或修改现有工程");
    if(baseline?.sourceComplete===false)warnings.push("上次正式分段全集未知，新增/移除关系只能视为候选");
    if(subtitleChanged&&!manifest.captionsEnabled)warnings.push("本次关闭字幕；旧字幕轨不能自动删除，请在剪映人工处理");
    // UUID/time never participate in the preview revision; compare inputs and
    // exact payload do. Storage key changes with identical bytes need not resend.
    const revision=fingerprint([manifest.episodeId,manifest.productionRevision,manifest.planRevision,manifest.mode,
        baseline?.manifestHash??null,manifest.sourceTargetIds,manifest.sourceComplete,manifest.captionsEnabled,
        manifest.subtitleHash,manifest.captions,clips.map(({material,...c})=>({...c,material:material.deliveryId===deliveryId?"new":material}))]);
    if(scope.expectedRevision&&scope.expectedRevision!==revision)throw new JianyingRevisionConflictError(scope.expectedRevision,revision);
    const media=mode==="incremental"?[...newMedia.values()]:pinned.map(item=>({...item,outputPath:item.path}));
    return {plan:{...plan,media:pinned},manifest,baseline,revision,changes,media,subtitleFiles,subtitleChanged,
        addedMediaBytes:media.reduce((sum,m)=>sum+m.bytes,0),warnings,
        summary:{newClips:changes.filter(c=>c.kind==="added").length,removedClips:changes.filter(c=>c.kind==="removed").length,
            unavailableClips:changes.filter(c=>c.kind==="unavailable").length,replacedClips:changes.filter(c=>c.kind==="video_replaced").length,
            unchangedClips:changes.filter(c=>c.kind==="unchanged").length,subtitleOnlyClips:changes.filter(c=>c.kind==="unchanged"&&c.subtitleChanged).length,
            reorderedClips:changes.filter(c=>c.reordered).length,newVideoFiles:media.length}};
}
function csvValue(value: unknown){
    const text=String(value??"");
    // Prevent spreadsheet formulas when clip and subtitle text are opened in Excel.
    return '"'+(/^[=+\-@\t\r]/.test(text)?"'"+text:text).replace(/"/g,'""')+'"';
}
const csv=(rows:unknown[][])=>"\uFEFF"+rows.map(row=>row.map(csvValue).join(",")).join("\r\n")+"\r\n";

export async function writeJianyingIncrementalDelivery(delivery:JianyingDeliveryComparison,writer:JianyingZipWriter){
    if(!delivery.baseline||delivery.manifest.mode!=="incremental")blocked("增量包缺少上次交付清单");
    // Verify all claims again, including those not copied. New bytes get another
    // streamed exact check, so no successful manifest is issued after mutation.
    try{
        for(const item of delivery.plan.media)if(selectedVideoArchiveDigest({filePath:item.filePath,sha256:item.sha256})!==item.sha256)
            blocked("交付期间选片归档内容发生变化","JIANYING_MEDIA_CHANGED",{targetId:item.targetId});
        for(const item of delivery.media)await writer.addFile(item.outputPath,item.filePath,item);
        for(const [path,content] of Object.entries(delivery.subtitleFiles))writer.addText("subtitles/"+path.split("/").at(-1),content);
        if(delivery.subtitleChanged) {
            const old=delivery.baseline.captions,newCues=delivery.manifest.captions;
            const counts=(cues:readonly JianyingCaption[])=>{
                const map=new Map<string,{cue:JianyingCaption;count:number}>();
                for(const cue of cues){const key=stable(cue),entry=map.get(key)??{cue,count:0};entry.count++;map.set(key,entry);}
                return map;
            };
            const was=counts(old),next=counts(newCues);
            const differences=[...new Set([...was.keys(),...next.keys()])].flatMap(key=>{
                const a=was.get(key),b=next.get(key),delta=(b?.count??0)-(a?.count??0);
                const c=(a??b)!.cue;
                return delta?[[delta>0?"新增":"移除",Math.abs(delta),c.startUs/1000000,(c.startUs+c.durationUs)/1000000,c.text]]:[];
            });
            writer.addText("subtitles/台词变化.csv",csv([["变化","条数","开始秒","结束秒","文本"],...differences]));
        }
        writer.addText("替换清单.csv",csv([["段 ID","变化","旧顺序","新顺序","旧时长(ms)","新时长(ms)","时长变化(ms)","时间线变化(ms)","旧文件","新素材来源交付","新文件","本次包含","字幕变化","建议"],
            ...delivery.changes.map(c=>[c.targetId,c.kind,c.previous?.order,c.current?.order,c.previous?.durationMs,c.current?.durationMs,c.durationDeltaMs,c.timelineShiftMs,
                c.previous?.material.filename,c.current?.material.deliveryId,c.current?.material.filename,c.material,c.subtitleChanged?"是":"否",c.warnings.join("；")])]));
        writer.addText("changes.json",JSON.stringify({contract:"jianying-increment-v1",baselineId:delivery.baseline.deliveryId,
            deliveryId:delivery.manifest.deliveryId,revision:delivery.revision,summary:delivery.summary,subtitleChanged:delivery.subtitleChanged,
            changes:delivery.changes,warnings:delivery.warnings},null,2)+"\n");
        writer.addText("使用说明.md",["# 剪映返修素材交接","",`上次交付：${delivery.baseline.deliveryId}`,`本次交付：${delivery.manifest.deliveryId}`,
            "","仅导出实际变化的媒体字节；相同媒体引用上次实际交付文件。请保留历次交付包。","本包不会覆盖剪映草稿，也不自动替换或删除剪辑轨道。",
            "请按替换清单的正式段 ID 和原素材文件，在剪映中人工替换并预览；核对实际入出点、字幕时间、关键帧、变速和转场。","",
            ...delivery.warnings.map(w=>"- "+w),""].join("\n"));
        writer.addText("manifest.json",JSON.stringify(delivery.manifest,null,2)+"\n");
        await writer.end();
    }catch(error){
        // Avoid hanging after a streamed media error. No completed manifest /
        // receipt may be recorded when the writer rejects.
        writer.terminate();
        await writer.end().catch(()=>undefined);
        throw error;
    }
    return delivery.manifest;
}
export function jianyingIncrementalFileName(delivery:JianyingDeliveryComparison){
    return safeDraftName(delivery.plan.name,"delivery",80)+"-返修-"+delivery.manifest.deliveryId.slice(-8)+".zip";
}
