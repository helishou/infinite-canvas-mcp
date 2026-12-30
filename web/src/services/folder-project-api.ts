import { getBackendTokenShared } from "@/lib/backend-token";
import { getBackendUrl, request } from "./backend-api";

export type SourceFile = {file:string;text:string;sha256:string};
export type Picture = {picture:number;assetId:string;name:string;lookId:string;purpose:string;file:string;sha256:string};
export type FolderSnapshot = {
    sessionId:string; directory:string; revision:string; project:{id:string;title:string;episodes:string[]};
    assets:Record<string,{id:string;name:string;kind:string;defaultLook:string;looks:Record<string,unknown>}>;
    episodes:Record<string,{id:string;title:string;scenes:string[];script:string;
        sceneRecords:Record<string,{id:string;shots:Array<{id:string;duration:number;visual?:string;[key:string]:unknown}>;clips:Array<{id:string;shotIds:string[]}>}>;
        prompts:Record<string,string>;selections:Record<string,{file:string;sha256?:string}>}>;
    references:Array<{episodeId:string;sceneId:string;clipId:string;references:Picture[];warnings:string[];issues:Array<{message:string}>}>;
    files:SourceFile[];media:Array<{file:string;sha256:string}>;
};
export type FolderDraft={file:string;baseline:string;baselineHash:string;text:string};
export type FolderConflict={file:string;baseline:string;local:string;remote:string;remoteHash:string;conflicts:Array<{path:string}>};
const base="/folder-projects";
export const openFolder=(directory:string,title?:string)=>request<FolderSnapshot>("POST",base+"/open",{directory,...(title?{title}:{})});
export const refreshFolder=(sessionId:string,revision:string,signal?:AbortSignal)=>request<FolderSnapshot|{unchanged:true;revision:string}>("GET",base+"/"+encodeURIComponent(sessionId)+"?revision="+encodeURIComponent(revision),undefined,{signal});
export const saveFolder=(sessionId:string,draft:FolderDraft)=>request<FolderSnapshot & {merged:boolean;receipt:{writes:number}}>("POST",base+"/"+encodeURIComponent(sessionId)+"/save",draft);
export const folderMedia=(snapshot:FolderSnapshot,file:string)=>{
    const row=snapshot.media.find(m=>m.file===file);
    if(!row)return undefined;
    return getBackendUrl().replace(/\/$/,"")+base+"/"+encodeURIComponent(snapshot.sessionId)+"/media?"+new URLSearchParams({file,sha256:row.sha256,token:getBackendTokenShared()});
};
