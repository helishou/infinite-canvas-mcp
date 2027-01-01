import {buildDirectorPack,segmentFromShotGroup,toPackShot,packImageType,orderedPackGroups,packStoryboard,type DirectorPackShot} from "./director-pack";
import {normalizeReferenceRole} from "@basketikun/canvas-agent/reference-contract";
import type {FolderPackEpisode} from "@/services/folder-project-api";

export async function buildFolderDirectorPack(ep:FolderPackEpisode,options:{media:boolean;prompts:boolean},read:(ref:FolderPackEpisode["clips"][number]["references"][number])=>Promise<Uint8Array>){
    if(ep.fpsDen!==1||!Number.isSafeInteger(ep.fpsNum)||ep.fpsNum<=0)throw Error("导演包仅支持整数帧率，不能自动改变本集帧率");
    const fps=ep.fpsNum;
    const sizes=new Set(ep.clips.map(c=>c.size??""));
    if(sizes.size>1)throw Error("本集各段尺寸不同，导演包只有一个输出尺寸，不能自动统一");
    const size=[...sizes][0];
    const [width,height]=size?size.split("x").map(Number):[1280,720];
    const scenes=new Map<string,number>(),shots:DirectorPackShot[]=[];
    let cursor=0;
    const segments=ep.clips.map((clip,index)=>{
        const frames=clip.shots.map(s=>Math.round(s.duration*fps));
        if(frames.some((f,i)=>!Number.isSafeInteger(f)||f<=0||Math.abs(f/fps-clip.shots[i].duration)>1e-6))
            throw Error("第 "+(index+1)+" 段镜头时长不能无损表示为导演包帧数");
        const total=frames.reduce((a,b)=>a+b,0),edge=clip.incomingBoundary;
        if(edge&&(edge.from!==ep.clips[index-1]?.clipId||edge.to!==clip.clipId))throw Error("导演包无法表示非相邻接续");
        if(options.prompts&&!clip.prompt.trim())throw Error("第 "+(index+1)+" 段缺少正式提示词");
        const seg=segmentFromShotGroup({index,id:clip.clipId,prompt:options.prompts?clip.prompt:"",durationSec:total/fps,fps,start:cursor/fps,continuityFromPrev:edge?.tailFrame===true});
        // Legacy helper rounds to centiseconds; the portable source owns the
        // exact frame count. Retain its duration and cumulative order.
        seg.durationSec=total/fps;seg.frameCount=seg.length=total;
        if(edge?.motionContext)seg.motionContextFromPrev=true;
        if(edge?.videoContinuation)seg.videoContinuationFromPrev=true;
        if(!scenes.has(clip.sceneId))scenes.set(clip.sceneId,scenes.size);
        if(options.prompts)clip.shots.forEach((shot,i)=>shots.push(toPackShot(shot,clip.clipId,scenes.get(clip.sceneId)!,clip.sceneId,frames[i])));
        cursor+=total;
        return seg;
    });
    const pack=buildDirectorPack({title:ep.title,output:{width,height,fps,continuityEnabled:ep.clips.some(c=>c.incomingBoundary?.tailFrame||c.incomingBoundary?.motionContext||c.incomingBoundary?.videoContinuation),continuityOverlapFrames:22},segments,shots});
    if(options.media)for(const [i,clip] of ep.clips.entries()){
        const group=pack.groups[i],directory="asset_groups/"+String(group.index).padStart(2,"0");
        for(const [j,ref] of [...clip.references].sort((a,b)=>a.picture-b.picture).entries()){
            if(ref.picture!==j+1)throw Error("第 "+(i+1)+" 段参考图编号缺失或重复");
            const bytes=await read(ref);
            const name="Picture"+ref.picture+"."+packImageType(bytes).extension;
            const role=normalizeReferenceRole(ref.role);
            group.images.push({name,bytes,role});
            group.segment.refs.push({index:j,role,fileName:name,type:"input",subfolder:directory,imageFile:directory+"/"+name});
        }
    }
    if(options.prompts)packStoryboard(pack.timeline);
    if(options.media)orderedPackGroups(pack);
    return pack;
}
