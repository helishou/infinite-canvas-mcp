import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { productionNumbering } from "@basketikun/canvas-agent/drama/production-contract";
import { createHash } from "node:crypto";
import { compileReferenceSubmission, noDialogue } from "@basketikun/canvas-agent/reference-contract";
import { formalClipScheduleIssue, formalClipSpeechIssue, validateH3SixSectionPrompt, writerQualityWarnings } from "@basketikun/canvas-agent/drama/segment-writer";
import { archivedMediaDigest, selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { stableH3Fingerprint } from "../canvas/h3-cache.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { createStores } from "../stores/index.js";
import { FORMAL_CLIP_MAX_SECONDS, sourceClipTiming } from "./clip-timing.js";
import type { EpisodeProductionService } from "./production.js";
import { segmentExecutionTargets } from "./segment-execution.js";

type Issue = { code: string; severity: "error" | "warning" | "unknown"; message: string };
const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value.filter(row => row && typeof row === "object") : [];

/** Bounded diagnostic for the current formal episode. This is not a visual or
 * semantic verdict and cannot submit, rewrite, approve or invalidate a take. */
export function auditDirectorPrompts(service: EpisodeProductionService, episodeId: string, targetIds?: readonly string[]) {
    const production = service.getForRead(episodeId);
    const director = production.draft.director;
    const source = director?.source;
    if (!source) throw new Error("本集没有正式制作稿");
    const canvasId = service.episodeInfo(episodeId).canvasId;
    const stores = createStores(service.storageDatabase());
    const planner = new H3RunPlanner(stores);
    const derived = canvasId ? planner.projectWithDerivedStoryboard(canvasId) : undefined;
    const project = derived?.project;
    const wanted = targetIds ? new Set(targetIds) : undefined;
    const formal = rows(source.segments);
    const numbering = new Map(productionNumbering(source).clips.map(clip=>[clip.segmentId,clip.clipNumber]));
    if (wanted && [...wanted].some(id => !formal.some(row => row.id === id))) throw new Error("找不到本集对应的剧情段");
    const targets = segmentExecutionTargets(project?.nodes, service.ownerIdentity(episodeId), { targetIds: new Set(formal.map(row => String(row.id))) });
    const selected = project ? new Map(planner.selectedOutputStates(project).map(row => [JSON.stringify([row.nodeId,row.segmentId]), row.state])) : new Map<string,string>();
    const digestMemo = new Map<string,string|null>();
    const digest = (key: string) => {
        if (!digestMemo.has(key)) {
            try { digestMemo.set(key, archivedMediaDigest(stores.media.meta(key))); }
            catch { digestMemo.set(key, null); }
        }
        return digestMemo.get(key) ?? null;
    };
    const clips = formal.flatMap((row,index) => {
        const targetId = String(row.id);
        if (wanted && !wanted.has(targetId)) return [];
        const target = targets.get(targetId);
        const prompt = String(target?.clip.prompt || "");
        const timing = sourceClipTiming(source, { id: targetId, shotIds: Array.isArray(row.shot_ids) ? row.shot_ids.map(String) : [] });
        const issues: Issue[] = [];
        const add = (code: string,severity: Issue["severity"],message: string) => issues.push({code,severity,message});
        if (!target) add("CLIP_BINDING_MISSING","unknown","本段没有唯一的现行画布执行载体，不能从旧稿或历史视频猜测提示词");
        if (!timing) add("CLIP_TIMING_UNKNOWN","error","正式镜头时长无法核实");
        else if (timing.duration > FORMAL_CLIP_MAX_SECONDS) add("CLIP_DURATION_LIMIT","error",`正式段时长 ${timing.duration} 秒，超过 ${FORMAL_CLIP_MAX_SECONDS} 秒上限`);
        let references: Array<{id:string;ordinal:number;role:string;purpose:string[];storageKey:string;sha256:string|null;subjectId?:string}> = [];
        if (target && project) {
            try {
                const compiled = compileReferenceSubmission(project, target.clip);
                references = compiled.references.filter(ref => ref.mediaType === "image").map(ref => ({
                    id: ref.id, ordinal: ref.ordinal, role: ref.role, purpose: ref.picturePurpose || [],
                    storageKey: ref.storageKey || "", sha256: ref.storageKey ? digest(ref.storageKey) : null,
                    ...(ref.subjectId ? {subjectId:ref.subjectId}:{}),
                }));
                for (const ref of references) if (!ref.sha256) add("REFERENCE_ARCHIVE_UNKNOWN","unknown",`参考图 ${ref.ordinal} 缺少可核验归档`);
                for (const problem of compiled.issues) add(problem.code,problem.severity,problem.message);
            } catch (error) { add("REFERENCE_COMPILATION_UNAVAILABLE","unknown",String(error)); }
        }
        if (target && !prompt.trim()) add("PROMPT_MISSING","error","现行段提示词为空");
        if (prompt.trim()) {
            const format = validateH3SixSectionPrompt(prompt);
            if (!format.ok) add("PROMPT_SIX_SECTION","warning",format.error);
            const schedule = formalClipScheduleIssue(source,targetId,prompt);
            if (schedule) add(schedule.code,"error",schedule.message);
            const speech = formalClipSpeechIssue(source,targetId,prompt);
            if (speech) add(speech.code,"error",speech.message);
            // Legacy prose remains usable but cannot establish formal shot coverage.
            if (timing && timing.shots.length > 1 && !/^[ \t]*(?:\[Shot\s+\d+\]|Shot\s+\d+\s*[:：])/im.test(noDialogue(prompt))) {
                add("PROMPT_SHOT_COVERAGE_UNKNOWN","warning","多镜段缺少明确逐镜标题，尚不能核验镜内导演描述覆盖");
            }
            if (target && project) for (const warning of writerQualityWarnings(prompt,references.length)) add("PROMPT_DIRECTOR_QUALITY","warning",warning);
        }
        const selectionKey = target?.clip.resultStorageKey ? String(target.clip.resultStorageKey) : "";
        const media = selectionKey ? stores.media.meta(selectionKey) : null;
        const take = target ? selectedH3Take(target.clip) : undefined;
        const candidateLog = typeof take?.generationLogId === "string" ? stores.logs.get(take.generationLogId) : null;
        const log = candidateLog && target && candidateLog.status === "success" && candidateLog.projectId === canvasId
            && candidateLog.nodeId === target.nodeId && candidateLog.segmentId === target.segmentId
            && candidateLog.outputs.some(output => output.storageKey === selectionKey) ? candidateLog : null;
        // Frame samples are requested positions, not proof that every frame or
        // the planned cut survived generation. Never invent a media duration.
        const actualMs = media?.mimeType.startsWith("video/") && Number(media.durationMs)>0 ? Number(media.durationMs) : null;
        const sampleTimes = new Set<number>();
        if (actualMs !== null) {
            sampleTimes.add(0);
            let elapsed=0;
            for (const shot of timing?.shots || []) {
                const midpoint=Math.round((elapsed+shot.duration/2)*1000);
                if (midpoint>=0 && midpoint<actualMs) sampleTimes.add(midpoint);
                elapsed += shot.duration;
            }
            sampleTimes.add(Math.max(0,Math.floor(actualMs)-100));
        }
        const inputFingerprint = target ? stableH3Fingerprint({targetId,shots:timing?.shots.map(s=>({id:s.id,source:s.sourceShot})),prompt,references}) : null;
        return [{targetId,clipNumber:numbering.get(targetId)??index+1,nodeId:target?.nodeId||null,segmentId:target?.segmentId||null,
            duration:timing?.duration??null,shotIds:timing?.shots.map(shot=>shot.id)??[],promptSha256:prompt ? createHash("sha256").update(prompt).digest("hex"):null,
            inputFingerprint, references, issues, technicalStatus:issues.some(issue=>issue.severity==="error")?"blocked":issues.length?"needs_review":"no_static_findings",
            semanticReview:"not_reviewed" as const,visualReview:"not_reviewed" as const,
            selectedVideo:selectionKey&&target?{storageKey:selectionKey,sha256:selectedVideoArchiveDigest(media),state:selected.get(JSON.stringify([target.nodeId,target.segmentId]))||"unknown",
                durationMs:actualMs,sampleTimesMs:[...sampleTimes].sort((a,b)=>a-b),generationLogId:log?.id??null,
                submitted:log?{model:log.model??null,workflow:log.workflow??null,taskId:log.runtimeTaskId??null,
                    promptSha256:log.prompt?createHash("sha256").update(log.prompt).digest("hex"):null}:null}:null}];
    });
    clips.sort((a,b)=>a.clipNumber-b.clipNumber);
    return {episodeId,productionRevision:production.revision,canvasRevision:project?.revision??null,sourceHash:director.sourceHash,
        mediaSubmitted:false as const,semanticVerified:false as const,clips};
}
