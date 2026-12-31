import { z } from "zod";
import { SpokenMs } from "./pacing.js";
import type { FolderProject } from "./folder-project.js";

/** Opt-in authored contract. Legacy Markdown, including authored timings, is
 * passed through byte-for-byte. No inference or heuristic conversion. */
export const structuredFolderPromptMarker = "<!-- canvas:structured-prompt:v1 -->";
const structured = z.object({
    header:z.string(),
    shots:z.array(z.object({shotId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),text:z.string().min(1)}).strict()).min(1),
    footer:z.string(),
}).strict();
const seconds = (ms:number)=>String(ms/1000);
export function renderFolderPromptTiming(project:FolderProject,episodeId:string,clipId:string,source:string) {
    if(!source.startsWith(structuredFolderPromptMarker))return {text:source,warnings:[] as string[]};
    if(!/^<!-- canvas:structured-prompt:v1 -->\r?\n/.test(source))throw Error("Structured prompt requires the exact version marker followed by JSON");
    const authored=structured.parse(JSON.parse(source.slice(source.indexOf("\n")+1)));
    const episode=project.episodes[episodeId],scene=episode&&Object.values(episode.sceneRecords).find(s=>s.clips.some(c=>c.id===clipId)),clip=scene?.clips.find(c=>c.id===clipId);
    if(!scene||!clip||authored.shots.length!==clip.shotIds.length||authored.shots.some((s,i)=>s.shotId!==clip.shotIds[i]))throw Error("Structured prompt shot IDs and order must exactly match the formal Clip; review the affected blocks");
    let start=0; const warnings:string[]=[];
    const blocks=authored.shots.map((block,index)=>{
        const shot=scene.shots.find(s=>s.id===block.shotId)!;
        const exact=shot.duration*1000,duration=Math.round(exact);
        if(!Number.isFinite(exact)||Math.abs(exact-duration)>1e-6||duration<=0||start+duration>15000)throw Error("Structured prompt requires positive millisecond-aligned formal durations totaling at most 15 seconds");
        // Only explicit spoken wrappers count; stage directions are not speech.
        // This is a pacing warning, never evidence of actual spoken output.
        const spoken=[...block.text.matchAll(/<d(?:\s[^>]*)?>([\s\S]*?)<\/d>/giu)].map(m=>m[1].replace(/^\s*\[[^\]\r\n]{1,40}\]\s*/,""));
        const estimated=spoken.reduce((n,line)=>n+SpokenMs(line),0);
        if(estimated>duration)warnings.push(`Shot ${index+1} (${block.shotId}): authored dialogue estimated ${seconds(estimated)}s exceeds ${seconds(duration)}s; review speech rate, pauses and tail audio before generation.`);
        const result=`[Shot ${index+1}] ${seconds(start)}–${seconds(start+duration)}s\n${block.text}`;
        start+=duration;return result;
    });
    return {text:[authored.header,...blocks,authored.footer].join("\n"),warnings};
}
