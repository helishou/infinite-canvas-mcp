import { DRAMA_VIDEO_RESOLUTION_TIERS, dramaVideoResolutionToH3, parseVideoPixelSize } from "@basketikun/canvas-agent/drama/video-resolution";
import type { FolderSnapshot } from "@/services/folder-project-api";
import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

export function folderClipResolution(snapshot:FolderSnapshot,episodeId:string,clipId:string){
    const episode=snapshot.episodes[episodeId];
    const clip=episode?.scenes.flatMap(id=>episode.sceneRecords[id].clips).find(row=>row.id===clipId);
    if(!clip)throw Error("段不存在");
    const inherited=episode.defaults?.videoSize??snapshot.project.videoSize;
    const effective=clip.videoSize??inherited;
    const pixel=parseVideoPixelSize(effective);
    const aspect=pixel&&pixel.height>pixel.width?"9:16":"16:9";
    const options=DRAMA_VIDEO_RESOLUTION_TIERS.map(tier=>({tier,size:dramaVideoResolutionToH3(tier,aspect)!.size}));
    return {explicit:clip.videoSize??null,inherited,effective,options};
}
export function folderSizeChange(snapshot:FolderSnapshot,episodeId:string,ids:string[],tier:string|null){
    const values:Record<string,string|null>={},expected:Record<string,string|null>={};
    for(const id of ids){
        const row=folderClipResolution(snapshot,episodeId,id);
        const option=row.options.find(o=>o.tier===tier);
        if(tier!==null&&!option)throw Error("未知分辨率档位");
        values[id]=option?.size??null;expected[id]=row.explicit;
    }
    return {episodeId,values,expected};
}
export function folderContinuityDraft(snapshot:FolderSnapshot,episodeId:string,ops:ProductionOperation[]){
    const file=snapshot.files.find(row=>row.file===`episodes/${episodeId}/episode.json`);
    if(!file)throw Error("正式分集文件不存在");
    const episode=snapshot.episodes[episodeId];
    if(!episode||episode.archivedAt)throw Error("分集已归档或不存在");
    const clips=episode.scenes.flatMap(id=>episode.sceneRecords[id].clips);
    const manifest=JSON.parse(file.text);
    for(const op of ops){
        if(op.type!=="set_director_boundary")throw Error("只允许承接设置");
        const b=op.boundary,idx=clips.findIndex(c=>c.id===b.from);
        if(idx<0||clips[idx+1]?.id!==b.to)throw Error("相邻段已变化，请刷新");
        manifest.boundaries=[...(manifest.boundaries??[]).filter((edge:{from:string})=>edge.from!==b.from),b];
    }
    return {file:file.file,baseline:file.text,baselineHash:file.sha256,text:JSON.stringify(manifest,null,2)+"\n"};
}
