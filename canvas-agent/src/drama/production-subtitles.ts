import { isSubjectPromptAssembly } from "./production-contract.js";
import { subjectShotWindows } from "./subject-assembly.js";

type Row = Record<string, any>;
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) : [];
const string = (value: unknown) => typeof value === "string" ? value : "";
const clean = (value: unknown) => string(value).trim();
const chars = (value: string) => Array.from(value);

export const DEFAULT_SUBTITLE_FPS = 24;
export type SubtitleCue = {
    index: number; timelineId: string; shotId: string; utteranceId: string;
    speaker: string; delivery?: string; voiceover: boolean; role: string;
    startFrame: number; endFrame: number; startSeconds: number; endSeconds: number; text: string;
};
export type SubtitleTrack = { timelineId: string; fps: number; cues: SubtitleCue[]; srt: string };
export type SubtitleSourceLine = {
    id: string; shotId: string; utteranceId?: string; speaker: string; text: string;
    source: "shot_dialogue" | "formal_utterance" | "missing_utterance";
    matched: boolean; reason?: string;
};
export type ResolvedSubtitleSource = { tracks: SubtitleTrack[]; lines: SubtitleSourceLine[]; cueLineId: Map<SubtitleCue,string> };

export function productionSourceFps(source: unknown) {
    const src = record(source), numerator = Number(src.fps_num), denominator = Number(src.fps_den ?? 1);
    return Number.isFinite(numerator) && numerator > 0 && Number.isFinite(denominator) && denominator > 0 ? numerator / denominator : DEFAULT_SUBTITLE_FPS;
}
export function srtTimestamp(seconds: number) {
    const total = Math.max(0, Math.round(seconds * 1000));
    const milliseconds = total % 1000, whole = Math.floor(total / 1000);
    return `${String(Math.floor(whole / 3600)).padStart(2, "0")}:${String(Math.floor(whole / 60) % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")},${String(milliseconds).padStart(3, "0")}`;
}
export function cuesToSrt(cues: readonly Pick<SubtitleCue, "text" | "startSeconds" | "endSeconds">[]) {
    return cues.length ? `${cues.map((cue,index) => `${index+1}\n${srtTimestamp(cue.startSeconds)} --> ${srtTimestamp(cue.endSeconds)}\n${cue.text}\n`).join("\n")}\n` : "";
}
function speakerName(src: Row, utterance: Row) {
    if (clean(utterance.speakerName)) return clean(utterance.speakerName);
    const subjectId = clean(utterance.speakerSubjectId);
    if (!subjectId) return "";
    const subject = rows(src.subject_registry).find(item => item.id === subjectId);
    const entity = record(subject?.entityRef);
    const registry = entity.kind === "character" ? rows(src.character_registry) : entity.kind === "scene" ? rows(src.scene_registry) : rows(src.asset_plan);
    const entityRow = registry.find(item => (item.id || item.asset_id) === entity.id);
    return clean(entityRow?.name || entityRow?.asset_name || entityRow?.scene_name || entityRow?.title || subject?.display_name || subject?.name || subjectId);
}

/** Resolve dialogue text once. Shot.dialogues is the editable truth, including an
 * explicit empty array. A historic utterance/ref can only supply timing when its
 * exact text/speaker and Shot association still agree. Missing utterance rows
 * are recovered only from unambiguous, same-Shot, valid ref evidence; no invented
 * speech, equal-length assignment by position alone, or arbitrary time slicing. */
export function resolveProductionSubtitles(source: unknown): ResolvedSubtitleSource {
    const src = record(source), fps = productionSourceFps(src);
    const lines: SubtitleSourceLine[] = [], cueLineId = new Map<SubtitleCue,string>();
    if (!isSubjectPromptAssembly(src)) return { tracks: [], lines, cueLineId };
    const shots = rows(src.shots), windows = subjectShotWindows(src);
    const byId = new Map<string, Row>(), duplicateIds = new Set<string>();
    for (const u of rows(src.utterances)) {
        const id = clean(u.id);
        if (!id) continue;
        if (byId.has(id)) duplicateIds.add(id); else byId.set(id, u);
    }
    const refOwners = new Map<string, Array<{shotId:string;ref:Row}>>();
    for (const shot of shots) for (const ref of rows(shot.utterance_refs)) {
        const id = clean(ref.utteranceId);
        if (!id) continue;
        const old = refOwners.get(id) ?? []; old.push({shotId:clean(shot.id),ref}); refOwners.set(id,old);
    }
    const cueRows: Array<{cue:SubtitleCue;line:SubtitleSourceLine}> = [];
    const formalLines = new Map<string,SubtitleSourceLine>();
    const canonicalLine = (shotId:string, row:Row, index:number):SubtitleSourceLine => ({
        id: JSON.stringify(["shot",shotId,index]), shotId, speaker:clean(row.speaker), text:string(row.text),
        source:"shot_dialogue", matched:false,
    });
    const validRef = (ref:Row, window:ReturnType<typeof windows.get>) => {
        if (!window) return false;
        const duration=window.endFrame-window.startFrame;
        return Number.isSafeInteger(duration) && duration>0 && Number.isSafeInteger(ref.localStartFrame) &&
            Number.isSafeInteger(ref.localEndFrame) && ref.localStartFrame>=0 && ref.localEndFrame>ref.localStartFrame && ref.localEndFrame<=duration;
    };
    const textRange = (ref:Row, text:string, allowLegacyDefaults=false):[number,number]|undefined => {
        const size=chars(text).length;
        const start=ref.textStart ?? (allowLegacyDefaults?0:undefined), end=ref.textEnd ?? (allowLegacyDefaults?size:undefined);
        if (!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||start>=size) return;
        // Old formal receipts already used clamping. Keep their valid prefix but
        // do not clamp a missing-utterance proof, which would invent correspondence.
        if (end>size && !allowLegacyDefaults) return;
        return [start,Math.min(end,size)];
    };
    const addCue = (line:SubtitleSourceLine,shotId:string,ref:Row,text:string,u?:Row) => {
        const window=windows.get(shotId);
        if (!window || !validRef(ref,window) || !text.trim()) return false;
        const startFrame=window.startFrame+Number(ref.localStartFrame), endFrame=window.startFrame+Number(ref.localEndFrame);
        if (!(Number.isFinite(startFrame)&&Number.isFinite(endFrame)&&endFrame>startFrame)) return false;
        const utteranceId=clean(ref.utteranceId);
        line.utteranceId=utteranceId; line.matched=true;
        cueRows.push({line,cue:{index:0,timelineId:window.timelineId,shotId,utteranceId,speaker:line.speaker,
            ...(clean(u?.delivery)?{delivery:u!.delivery}:{}),voiceover:u?.voiceover===true,role:clean(ref.role)||"speaker",
            startFrame,endFrame,startSeconds:startFrame/fps,endSeconds:endFrame/fps,text}});
        return true;
    };
    // Use a separate pass for each Shot; a canonical legacy line never consumes a ref from another Shot.
    for (const shot of shots) {
        const shotId=clean(shot.id), window=windows.get(shotId), refs=rows(shot.utterance_refs);
        if (!shotId) continue;
        if (Array.isArray(shot.dialogues)) {
            const entries=rows(shot.dialogues).map((r,index)=>({r,index})).filter(({r})=>clean(r.text));
            const sourceLines=entries.map(({r,index})=>canonicalLine(shotId,r,index));
            lines.push(...sourceLines);
            type Candidate = {ref:Row; refIndex:number; u?:Row; priority:number};
            const choices:Candidate[][]=entries.map(({r,index}) => {
                const text=string(r.text), speaker=clean(r.speaker);
                if (!speaker) return [];
                return refs.flatMap((ref,refIndex):Candidate[] => {
                    if (!validRef(ref,window)) return [];
                    const id=clean(ref.utteranceId);
                    if (!id||duplicateIds.has(id)) return [];
                    const u=byId.get(id);
                    if (u) {
                        const range=textRange(ref,string(u.text),true);
                        if (!range||speakerName(src,u)!==speaker) return [];
                        const slice=chars(string(u.text)).slice(...range).join("");
                        return slice===text ? [{ref,refIndex,u,priority:3}] : [];
                    }
                    const owners=refOwners.get(id)||[];
                    // A standalone orphan ref has to cover the complete current
                    // authored line. A text slice from an unknown cross-Shot line
                    // isn't enough evidence to assign the missing remainder.
                    if (owners.length!==1||ref.role==="reaction") return [];
                    const range=textRange(ref,text);
                    if (!range||range[0]!==0||range[1]!==chars(text).length) return [];
                    // Explicit ID created by the storyboard/shot writer or an
                    // explicit legacy line ID establishes identity stronger than length.
                    const explicit=clean(r.utteranceId||r.id);
                    const deterministic=id===`UTT:${shotId}:${index+1}`;
                    if (explicit&&explicit!==id) return [];
                    if (explicit||deterministic) return [{ref,refIndex,priority:2}];
                    // Unknown identifiers can be recovered only if the ref itself
                    // carries the exact text and speaker. Length alone does not
                    // prove that the current line owns an old orphaned ref.
                    return string(ref.text)===text&&clean(ref.speaker)===speaker ? [{ref,refIndex,priority:1}] : [];
                });
            });
            // Only assign mutually unique best candidates. A stronger exact ID
            // disambiguates legacy same-length siblings without their array order.
            const best=choices.map(c=>c.filter(candidate=>candidate.priority===Math.max(0,...c.map(x=>x.priority))));
            for (const [index,line] of sourceLines.entries()) {
                const candidates=best[index];
                const candidate=candidates.length===1?candidates[0]:undefined;
                const peers=candidate?best.filter((other,j)=>j!==index&&other.some(c=>c.refIndex===candidate.refIndex&&c.priority>=candidate.priority)):[];
                if (!candidate||peers.length||!addCue(line,shotId,candidate.ref,line.text,candidate.u)) {
                    line.reason=!line.speaker?"speaker_missing":!window?"shot_window_missing":!refs.length?"timing_reference_missing":candidates.length>1||peers.length?"ambiguous_reference":"unverified_reference";
                }
            }
            continue;
        }
        // No own Shot.dialogues: keep the original structured utterance slices.
        const seen=new Set<string>();
        for (const [index,ref] of refs.entries()) {
            const id=clean(ref.utteranceId), u=byId.get(id);
            const refKey=JSON.stringify([id,ref.textStart,ref.textEnd,ref.localStartFrame,ref.localEndFrame]);
            if (seen.has(refKey)) {
                const line=formalLines.get(id);
                if (line) line.reason="duplicate_formal_reference";
                continue;
            }
            seen.add(refKey);
            if (!u||duplicateIds.has(id)) {
                lines.push({id:JSON.stringify(["missing",shotId,index]),shotId,utteranceId:id,speaker:"",text:"",source:"missing_utterance",matched:false,reason:"utterance_missing_or_ambiguous"});
                continue;
            }
            const line=formalLines.get(id)||{id:JSON.stringify(["utterance",id]),shotId,utteranceId:id,speaker:speakerName(src,u),text:string(u.text),source:"formal_utterance" as const,matched:false};
            if (!formalLines.has(id)) { formalLines.set(id,line); lines.push(line); }
            const range=textRange(ref,line.text,true), part=range?chars(line.text).slice(...range).join(""):"";
            if (!range||!line.speaker||!addCue(line,shotId,ref,part,u)) line.reason="invalid_formal_reference";
        }
    }
    // A retained utterance without refs is only a current formal line when its
    // owner has no explicit Shot.dialogues. Old superseded utterances are not new speech.
    for (const [id,u] of byId) {
        if (refOwners.has(id)||formalLines.has(id)||!clean(u.text)) continue;
        const shotId=clean(record(u.start).shotId||u.shot_id);
        if (shots.some(s=>s.id===shotId&&Array.isArray(s.dialogues))) continue;
        lines.push({id:JSON.stringify(["utterance",id]),shotId,utteranceId:id,speaker:speakerName(src,u),text:string(u.text),source:"formal_utterance",matched:false,reason:"timing_reference_missing"});
    }
    for (const [id,line] of formalLines) {
        const expected=chars(line.text).length;
        const used=cueRows.filter(row=>row.line===line).map(row=>row.cue);
        const owners=refOwners.get(id)||[];
        const ranges=owners.flatMap(owner=>{
            if (!used.some(c=>c.shotId===owner.shotId&&c.startFrame===(windows.get(owner.shotId)?.startFrame??NaN)+owner.ref.localStartFrame
                &&c.endFrame===(windows.get(owner.shotId)?.startFrame??NaN)+owner.ref.localEndFrame)) return [];
            const range=textRange(owner.ref,line.text,true);
            return range?[range]:[];
        }).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
        let cursor=0;
        for (const [start,end] of ranges) {
            if (start!==cursor) {line.reason??="incomplete_or_overlapping_text_range";break;}
            cursor=end;
        }
        if (cursor!==expected) line.reason??="incomplete_or_overlapping_text_range";
    }
    const order=new Map(rows(src.ledger?.timelines).map((timeline,index)=>[clean(timeline.id),index]));
    cueRows.sort((a,b)=>(order.get(a.cue.timelineId)??Number.MAX_SAFE_INTEGER)-(order.get(b.cue.timelineId)??Number.MAX_SAFE_INTEGER)
        ||a.cue.startFrame-b.cue.startFrame||a.cue.endFrame-b.cue.endFrame||a.cue.speaker.localeCompare(b.cue.speaker));
    const groups=new Map<string,SubtitleCue[]>();
    for (const {cue,line} of cueRows) {
        const track=groups.get(cue.timelineId)||[];
        cue.index=track.length+1; track.push(cue); groups.set(cue.timelineId,track);
        cueLineId.set(cue,line.id);
    }
    return {tracks:[...groups].map(([timelineId,cues])=>({timelineId,fps,cues,srt:cuesToSrt(cues)})),lines,cueLineId};
}
export function productionSubtitleTracks(source:unknown):SubtitleTrack[] { return resolveProductionSubtitles(source).tracks; }
