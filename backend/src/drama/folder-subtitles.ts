import {parseFolderPrompt, resolveFolderSpeech} from "@basketikun/canvas-agent/drama/folder-prompt-timing";
import { folderExecutionHash } from "@basketikun/canvas-agent/drama/folder-execution";
import type { FolderEpisode } from "@basketikun/canvas-agent/drama/folder-project";

const rows=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.filter((v):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v)):[];
const same=(a:unknown,b:unknown)=>folderExecutionHash(a)===folderExecutionHash(b);

/** The current folder's shots own dialogue and timing. Convert them to the
 * established subtitle resolver input, never to a second persisted source.
 * Unknown/stale input is reported, without assuming its audio matches today's
 * dialogue. A legacy episode SRT is an archive, never today's timing evidence. */
export function folderSubtitleSource(ep:FolderEpisode,verifiedClips:ReadonlySet<string>){
    const numerator=Number(ep.fps_num??24),denominator=Number(ep.fps_den??1);
    const validFps=Number.isSafeInteger(numerator)&&numerator>0&&Number.isSafeInteger(denominator)&&denominator>0&&numerator/denominator<=120;
    const fps=validFps?numerator/denominator:24;
    const utterances=new Map<string,Record<string,unknown>>(),conflicts=new Set<string>();
    const shots:Record<string,unknown>[]=[];
    for(const sceneId of ep.scenes){
        const scene=ep.sceneRecords[sceneId];
        for(const clip of scene.clips){
            const ordered=clip.shotIds.map(id=>scene.shots.find(s=>s.id===id)!);
            const prompt=verifiedClips.has(clip.id)?parseFolderPrompt(ep.prompts[clip.id]??""):undefined;
            const events=prompt?.crossShotDialogue?.length
                ?resolveFolderSpeech(prompt,ordered,ep.fps_num?fps:0).events:[];
            for(const shot of ordered){
                const id=shot.id;
                const frames=shot.duration*fps;
                const refs=[...rows(shot.utterance_refs)];
                const dialogue=shot.dialogues??shot.dialogue;
                const dialogues=Array.isArray(dialogue)?dialogue.map(v=>typeof v==="string"?{text:v,speaker:""}:v):
                    typeof dialogue==="string"?[{text:dialogue,speaker:""}]:undefined;
                const originalFrames=shot.duration_frames;
                const usable=verifiedClips.has(clip.id)&&validFps&&Math.abs(frames-Math.round(frames))<1e-6&&
                    (originalFrames===undefined||originalFrames===Math.round(frames));
                // Migrated formal utterances are embedded in the owning shot, so
                // editing them also changes the exact execution input digest.
                const ownUtterances=[...rows(shot.subtitleUtterances)];
                let usingProjection=false;
                const projected=events.filter(e=>e.shotId===id);
                // Preserve existing subtitle records. Only fill unbound intervals
                // with explicit author timings from this exact verified take.
                if(!refs.length&&projected.length&&!ownUtterances.length&&
                    (!dialogues?.length||dialogues.length===projected.length&&dialogues.every((d,i)=>
                        d?.speaker===projected[i].speaker&&(d?.text===projected[i].sourceText||d?.text===projected[i].words)))){
                    usingProjection=true;
                    for(const e of projected){
                        const key=JSON.stringify(["clip-dialogue",clip.id,e.id]);
                        ownUtterances.push({id:key,text:e.sourceText,speakerName:e.speaker});
                        refs.push({utteranceId:key,textStart:e.textStart,textEnd:e.textEnd,role:"speaker",
                            localStartFrame:e.timed?Math.round(e.begin*fps):-1,localEndFrame:e.timed?Math.round(e.end*fps):-1});
                    }
                }
                for(const u of ownUtterances){
                    const key=typeof u.id==="string"?u.id:"";
                    if(!key)continue;
                    if(utterances.has(key)&&!same(utterances.get(key),u)) conflicts.add(key);
                    else utterances.set(key,u);
                }
                shots.push({id,story_order:shots.length,timeline_id:"main",duration_frames:Math.max(1,Math.round(frames)),
                    ...(dialogues!==undefined&&!usingProjection?{dialogues}:{}),
                    utterance_refs:refs.map(r=>usable&&ownUtterances.some(u=>u.id===r.utteranceId)?r:{...r,localStartFrame:-1,localEndFrame:-1})});
            }
        }
    }
    return {version:2,prompt_assembly:{version:2},ledger:{contract_version:2,timelines:[{id:"main",start_frame:0}]},
        fps_num:validFps?numerator:24,fps_den:validFps?denominator:1,shots,
        utterances:[...utterances].filter(([id])=>!conflicts.has(id)).map(([,u])=>u)};
}
