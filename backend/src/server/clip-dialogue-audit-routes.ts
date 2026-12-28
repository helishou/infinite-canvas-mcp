import { createHash, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import path from "node:path";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { readOrderedNodes } from "../stores/canvas-project-storage.js";
import type { Request, Response, Router } from "express";
import type { BackendDatabase } from "../db.js";
import type { EpisodeProductionService } from "../drama/production.js";
import { segmentExecutionTargets } from "../drama/segment-execution.js";
import { clipAuditScript, compareClipDialogue, finalDialoguePlan, finalDialogueRepairTargets } from "../drama/clip-dialogue-audit.js";
import { automaticDialogueAuditEnabled, canStartAutomaticDialogueAudit } from "../drama/pipeline/auto-dialogue-audit.js";
import type { JobRow, PipelineRow } from "../drama/pipeline-store.js";
import { archivedDurationSeconds, clipDurationMatches, finalTechnicalProof, sequenceConcatMatches } from "../drama/final-compose-guards.js";
import { sourceClipTiming } from "../drama/clip-timing.js";
import { decodeStoredJson } from "../json-storage.js";
import { audioTranscribeCapability } from "../runtime/audio-transcribe.js";
import { resolveWhisperRuntime, type ClipTranscript, type SubtitleTranscribeBackend } from "../runtime/subtitle-transcribe.js";

type ArchiveProof = { filePath: string; sha256?: string | null; bytes: number };
const archiveIdentity = (media?: ArchiveProof | null) => media ? [media.filePath,media.bytes,media.sha256].join("\0") : "";
const archiveStamp = (media: ArchiveProof) => {
    try {
        const stat = statSync(media.filePath);
        return stat.isFile() ? [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(":") : "";
    } catch { return ""; }
};
/** Never infer byte identity from storageKey, size or timestamps. Hash only explicit
 * starts and completed evidence reads, not frequent progress polls. */
async function archiveMatches(media: ArchiveProof): Promise<boolean> {
    try {
        const before = statSync(media.filePath);
        if (!before.isFile() || before.size !== media.bytes || !/^[a-f0-9]{64}$/.test(media.sha256 || "")) return false;
        const hash = createHash("sha256");
        for await (const bytes of createReadStream(media.filePath)) hash.update(bytes);
        const after = statSync(media.filePath);
        return before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs
            && before.ino === after.ino && hash.digest("hex") === media.sha256;
    } catch { return false; }
}
const sameStoredDraft = (a: unknown, b: unknown) => a === b || (a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b)));
const archiveChanged = "成片归档字节与登记摘要不一致，无法使用旧转录证据，请核对归档";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 32);
function deterministicAutomaticAuditId(renderTaskId: string, prefix: string) {
    const hex = digest([renderTaskId,prefix]);
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Only a concrete observed anomaly supports a paid, user-confirmed repair.
 * Stale input, incomplete ASR or uncertain silence remain review-only. */
function hasDialogueRepairEvidence(report: ReturnType<typeof compareClipDialogue>) {
    return report.status === "review" && (report.unmatchedSpeech.length > 0
        || report.lines.some(line => ["suspected_omission","suspected_truncation","timing_mismatch"].includes(line.status)
            || line.reviewCues.length > 0));
}

type RepairEvidence = { taskId: string; evidenceToken: string };
/** Recompute the exact evidence rather than trusting a user-supplied ASR verdict.
 * The final synchronous guard also fences draft/selected take/archive changes
 * during the scheduler's asynchronous model and input preflight. */
export async function prepareDialogueRepair(db: BackendDatabase, dramaId: string, episodeId: string, targetId: string, evidence: RepairEvidence) {
    const stale = () => new Error("DIALOGUE_REPAIR_STALE: 核对证据、采用成片或正式分镜已变化，请重新核对");
    const read = () => {
        const episode = db.getDramaEpisode(episodeId);
        const row = db.db.prepare("SELECT revision,draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId);
        if (!episode?.canvasId || episode.dramaId !== dramaId || !row || row.archived_at) throw stale();
        const director = decodeStoredJson<Record<string,any>>(row.draft_json).director;
        const target = segmentExecutionTargets(readOrderedNodes(db.db,episode.canvasId),{kind:"episode",id:episodeId},{targetIds:new Set([targetId])}).get(targetId);
        const key = String(target?.clip.resultStorageKey || "");
        const logId = String(target ? selectedH3Take(target.clip)?.generationLogId || target.clip.generationLogId || "" : "");
        const media = db.getMediaFile(key);
        const task = db.getTask(evidence.taskId);
        const selected = task?.params?.dialogueAuditSelection;
        const plan = director?.source && clipAuditScript(director.source,targetId);
        if (!target || !plan || !media?.sha256 || !media.mimeType.startsWith("video/") || target.clip.inputOutdated === true || !task
            || task.kind !== "subtitle-transcribe" || task.status !== "succeeded" || task.params.dialogueAuditMode !== "segments"
            || !task.id.startsWith("clip-audit-episode-v3-") || !Array.isArray(selected)
            || selected.filter(item=>item.targetId===targetId).length!==1
            || !selected.some(item=>item.targetId===targetId && item.storageKey===key && item.generationLogId===logId)
            || !Array.isArray(task.input.storageKeys) || !task.input.storageKeys.includes(key)
            || (task.input.expectedMediaSha256 as Record<string,string> | undefined)?.[key]!==media.sha256) throw stale();
        const transcript: ClipTranscript | undefined = Array.isArray(task.result?.transcripts)
            ? task.result.transcripts.find(item=>item?.storageKey===key && item.mediaSha256===media.sha256 && Array.isArray(item.words)
                && Number.isFinite(item.durationSeconds) && item.durationSeconds>0) : undefined;
        if (!transcript || !hasDialogueRepairEvidence(compareClipDialogue(plan,transcript))) throw stale();
        const token = dialogueRepairToken(episodeId,targetId,target.nodeId,target.segmentId,row.revision,logId,key,media.sha256,plan,target.clip,task.id,transcript);
        const stamp = archiveStamp(media);
        if (token!==evidence.evidenceToken || !stamp) throw stale();
        return {media, stamp, draft:row.draft_json};
    };
    const initial=read();
    const pipelineBefore=db.db.prepare("SELECT revision,status FROM drama_pipelines WHERE drama_id=?").get(dramaId);
    if (!await archiveMatches(initial.media)) throw stale();
    const guard=()=>{
        const live=read();
        const pipelineNow=db.db.prepare("SELECT revision,status FROM drama_pipelines WHERE drama_id=?").get(dramaId);
        if (pipelineNow?.status==="paused" && (pipelineBefore?.status!=="paused" || pipelineBefore.revision!==pipelineNow.revision)) throw stale();
        if (!sameStoredDraft(initial.draft,live.draft) || archiveIdentity(initial.media)!==archiveIdentity(live.media) || initial.stamp!==live.stamp) throw stale();
    };
    guard();
    return guard;
}
function dialogueRepairToken(...fields: unknown[]) { return createHash("sha256").update(JSON.stringify(fields)).digest("hex"); }

/** Explicit review of the adopted take. GET is always read-only; only POST can start local ASR.
 * No path to the movie generator, subtitle edits, external inference or model downloads. */
export function registerClipDialogueAuditRoutes(router: Router, service: EpisodeProductionService,
    transcriber: Pick<SubtitleTranscribeBackend, "start" | "isExecuting">, capability = audioTranscribeCapability) {
    const run = async (req: Request, res: Response) => {
        const episodeId = String(req.params.episodeId), targetId = String(req.params.targetId);
        const start = req.method === "POST", input = start ? req.body : req.query;
        const key = input?.storageKey;
        const stale = () => res.status(409).json({ ok: false, error: "所选成片、Clip 归属或核对版本已变化，请刷新后重新核对" });
        if (typeof key !== "string" || !key || (!start && typeof input?.taskId !== "string"))
            return res.status(400).json({ ok: false, error: "需要当前采用成片的 storageKey；查询还需 taskId" });
        try {
            const db = service.storageDatabase();
            const episode = db.getDramaEpisode(episodeId);
            if (!episode) return res.status(404).json({ ok: false, error: "未找到分集" });
            const nodes = episode.canvasId ? readOrderedNodes(db.db, episode.canvasId) : undefined;
            const target = segmentExecutionTargets(nodes, { kind: "episode", id: episodeId }, { targetIds: new Set([targetId]) }).get(targetId);
            if (target?.clip.resultStorageKey !== key) return stale();
            const generationLogId = String(selectedH3Take(target.clip)?.generationLogId || target.clip.generationLogId || "");
            if (input.generationLogId !== undefined && input.generationLogId !== generationLogId) return stale();
            // Stored source only, without building a production projection or materialising a draft on a poll.
            const row = db.db.prepare("SELECT revision,draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId);
            const director = row ? decodeStoredJson<Record<string,any>>(row.draft_json).director : undefined;
            const script = director?.source ? clipAuditScript(director.source, targetId) : undefined;
            const context = { sourceHash: director?.sourceHash, revision: row?.revision, storageKey: key, generationLogId, plan: script };
            const unavailable = (message: string, reason?: "archive_changed" | "archive_missing") => res.json({ ok: true, state: "unavailable", message, ...context, ...(reason ? {reason} : {}) });
            if (!script) return unavailable("无可核对的正式镜头分组或时长");
            const media = db.getMediaFile(key);
            if (!media || !media.mimeType?.startsWith("video/") || !media.sha256) return unavailable("成片未归档为可识别的视频，无法核对", "archive_missing");
            const file = statSync(media.filePath, { throwIfNoEntry: false });
            if (!file?.isFile() || !file.size) return unavailable("成片文件已不在归档位置，无法回听核对", "archive_missing");
            if (file.size !== media.bytes) return unavailable(archiveChanged, "archive_changed");
            const stillCurrent = () => {
                const now = db.getDramaEpisode(episodeId);
                if (now?.canvasId !== episode.canvasId) return false;
                const current = segmentExecutionTargets(now?.canvasId ? readOrderedNodes(db.db, now.canvasId) : undefined, {kind:"episode",id:episodeId},{targetIds:new Set([targetId])}).get(targetId);
                const saved = db.db.prepare("SELECT revision,draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId);
                return current?.clip.resultStorageKey === key && String(selectedH3Take(current.clip)?.generationLogId || current.clip.generationLogId || "") === generationLogId
                    && saved?.revision === row?.revision && sameStoredDraft(saved?.draft_json, row?.draft_json) && archiveIdentity(db.getMediaFile(key)) === archiveIdentity(media);
            };
            const ready = async (transcript?: ClipTranscript) => {
                if (transcript && !await archiveMatches(media)) return unavailable(archiveChanged, "archive_changed");
                if (!stillCurrent()) return stale();
                const report = compareClipDialogue(script, transcript);
                if (target.clip.inputOutdated === true) {
                    report.note = "该成片的生成输入已过期；以下比较采用当前制作稿。" + report.note;
                    if (report.status === "matched" || report.status === "no_dialogue") report.status = "review";
                }
                return res.json({ ok: true, state: "ready", message: "已按当前制作稿核对", ...context, report });
            };
            if (script.length && script.every(line => line.crossBoundary)) return await ready();
            // Old receipts did not bind the exact bytes consumed by the ASR worker.
            const scope = "clip-audit-v3-" + digest([episodeId, targetId, key, media.sha256]) + "-";
            let task;
            if (start) {
                const runtime = resolveWhisperRuntime();
                const prefix = scope + digest(runtime) + "-";
                const prior = () => db.db.prepare("SELECT id FROM tasks WHERE kind='subtitle-transcribe' AND id GLOB ? ORDER BY created_at DESC,rowid DESC LIMIT 1")
                    .get(prefix + "*") as { id: string } | undefined;
                task = (latest => latest ? db.getTask(latest.id) : null)(prior());
                if (task?.status !== "succeeded" && !(task && transcriber.isExecuting(task.id))) {
                    if (!await archiveMatches(media)) return unavailable(archiveChanged, "archive_changed");
                    if (!stillCurrent()) return stale();
                    const latest = prior();
                    task = latest ? db.getTask(latest.id) : null;
                    if (task?.status !== "succeeded" && !(task && transcriber.isExecuting(task.id))) {
                        const local = capability(runtime);
                        if (!local.available || !local.modelPath) return unavailable(local.reason || "未找到本地 Whisper 模型，未启动转录");
                        const taskId = task && ["queued", "running"].includes(task.status) ? task.id : prefix + randomUUID();
                        // Whisper accepts an absolute checkpoint as --model; this branch cannot fall back to downloading a model by name.
                        task = transcriber.start({ ...runtime, storageKeys: [key], expectedMediaSha256: { [key]: media.sha256 }, model: path.resolve(local.modelPath) }, taskId);
                    }
                }
            } else {
                const id = String(input.taskId);
                if (!id.startsWith(scope) || !/^[0-9a-f]{32}-[0-9a-f-]{36}$/.test(id.slice(scope.length))) return stale();
                task = db.getTask(id);
            }
            if (!task || task.kind !== "subtitle-transcribe" || !Array.isArray(task.input.storageKeys)
                || task.input.storageKeys.length !== 1 || task.input.storageKeys[0] !== key || (task.input.expectedMediaSha256 as Record<string,string> | undefined)?.[key] !== media.sha256) return stale();
            if (task.status === "succeeded") {
                const transcripts = task.result?.transcripts;
                const transcript: ClipTranscript | undefined = Array.isArray(transcripts) ? transcripts.find(t => t?.storageKey === key) : undefined;
                return transcript && transcript.mediaSha256 === media.sha256 && Array.isArray(transcript.words) && Number.isFinite(transcript.durationSeconds) && transcript.durationSeconds > 0 ? await ready(transcript) : unavailable("转录任务未返回本段词级证据");
            }
            if (task.status === "queued" || task.status === "running") {
                if (!transcriber.isExecuting(task.id)) return unavailable("本地转录已中断，请点击核对以恢复同一任务");
                return res.status(202).json({ ok: true, state: "pending", message: "正在本地转录成片原声", taskId: task.id, ...context });
            }
            return unavailable(task.error || "本地转录已停止，未得到核对结果");
        } catch (error) {
            return res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "无法核对成片对白" });
        }
    };
    const episodeRoute = async (req: Request, res: Response) => {
        const episodeId = String(req.params.episodeId);
        const start = req.method === "POST", input = start ? req.body : req.query;
        try {
            const db = service.storageDatabase();
            const episode = db.getDramaEpisode(episodeId);
            if (!episode) return res.status(404).json({ ok: false, error: "未找到分集" });
            const nodes = episode.canvasId ? readOrderedNodes(db.db, episode.canvasId) : undefined;
            const allTargets = segmentExecutionTargets(nodes, { kind: "episode", id: episodeId });
            const row = db.db.prepare("SELECT revision,draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId);
            const director = row ? decodeStoredJson<Record<string,any>>(row.draft_json).director : undefined;
            const source = director?.source;
            const formal: Array<{ id: string; shot_ids: string[] }> = Array.isArray(source?.segments) ? source.segments : [];
            const finalMode = req.path.endsWith("/final-dialogue-audit");
            const automatic = start && finalMode ? input?.automaticRender : undefined;
            const allowedAutomatic = () => {
                if (!automatic) return true;
                if (!automaticDialogueAuditEnabled() || typeof automatic.jobId !== "string" || !Number.isInteger(automatic.pipelineRevision)) return false;
                const job = db.db.prepare("SELECT * FROM drama_pipeline_jobs WHERE id=? AND episode_id=?").get(automatic.jobId,episodeId) as JobRow | undefined;
                const pipeline = job && db.db.prepare("SELECT * FROM drama_pipelines WHERE drama_id=?").get(job.drama_id) as PipelineRow | undefined;
                const archived = db.db.prepare("SELECT archived_at FROM episode_productions WHERE episode_id=?").get(episodeId)?.archived_at;
                if (!job || !pipeline || pipeline.revision !== automatic.pipelineRevision || !canStartAutomaticDialogueAudit(pipeline,Boolean(archived),job,automatic)) return false;
                let payload: Record<string,unknown>;
                try { payload = JSON.parse(job.payload_json); } catch { return false; }
                return payload.autoDialogueAuditRevision === pipeline.revision;
            };
            const stale = () => res.status(409).json({ ok: false, error: "核对任务与当前范围或成片版本不一致，请重新核对" });
            const taskId = !start && typeof input?.taskId === "string" ? input.taskId : "";
            const pollTask = taskId ? db.getTask(taskId) : null;
            if (taskId && (!pollTask || pollTask.kind !== "subtitle-transcribe")) return stale();
            const savedSelection = pollTask?.params?.dialogueAuditSelection;
            if (taskId && !Array.isArray(savedSelection)) return stale();
            type Selection = { targetId: string; storageKey: string; generationLogId: string };
            const take = (id: string): Selection => {
                const clip = allTargets.get(id)?.clip;
                return { targetId: id, storageKey: String(clip?.resultStorageKey || ""),
                    generationLogId: String(clip ? selectedH3Take(clip)?.generationLogId || clip.generationLogId || "" : "") };
            };
            const requested = start && input?.entries !== undefined ? input.entries : savedSelection ?? formal.map(g => take(g.id));
            if (!Array.isArray(requested)) return stale();
            const selected = new Map<string, Selection>();
            for (const item of requested) {
                if (!item || typeof item.targetId !== "string" || !formal.some(g => g.id === item.targetId) || selected.has(item.targetId)) return stale();
                const live = take(item.targetId);
                if (item.storageKey !== live.storageKey || (item.generationLogId ?? "") !== live.generationLogId) return stale();
                selected.set(item.targetId, live);
            }
            const frozen = formal.filter(g => selected.has(g.id)).map(g => selected.get(g.id)!);
            const archive = (key: string) => {
                const media = key ? db.getMediaFile(key) : undefined;
                if (!media?.mimeType?.startsWith("video/") || !media.sha256) return;
                const file = statSync(media.filePath, { throwIfNoEntry: false });
                return file?.isFile() && file.size > 0 && file.size === media.bytes ? media : undefined;
            };
            type Entry = Selection & { segmentNumber: number; plan: NonNullable<ReturnType<typeof clipAuditScript>>; reason: string; sha256?: string; outdated?: boolean };
            let entries: Entry[] = formal.map((g, i) => {
                const live = take(g.id);
                const plan = clipAuditScript(source, g.id);
                const media = archive(live.storageKey);
                const reason = !live.storageKey ? "missing_selection" : !media ? "archive_missing"
                    : !selected.has(g.id) ? "not_requested" : !plan ? "no_plan"
                    : plan.length && plan.every(line => line.crossBoundary) ? "cross_boundary" : "";
                return { ...live, segmentNumber: i + 1, plan: plan ?? [], reason, sha256: media?.sha256 || undefined,
                    outdated: allTargets.get(g.id)?.clip.inputOutdated === true };
            });
            const final = director?.workflow?.finalResource;
            let finalTiming: ReturnType<typeof finalDialoguePlan>;
            const context = { sourceHash: director?.sourceHash, revision: row?.revision, mode: finalMode ? "final" : "segments" };
            let technical: {state:"recorded"|"legacy"|"inconsistent"|"verified"; width?: number; height?: number; durationMs?: number; hasAudio?: boolean} | undefined;
            const invalidFinal = (message: string) => res.json({ ok: true, state: "unavailable", message, ...context,
                total: 0, completed: 0, eligible: 0, progress: 0, segments: [] });
            if (finalMode) {
                const manifest = final?.clipManifest?.clips;
                if (!final?.storageKey || (episode.finalResource && episode.finalResource !== final.storageKey) || episode.finalStale || final.stale || final.clipManifest?.version !== 1 || !Array.isArray(manifest)
                    || !formal.length || manifest.length !== formal.length) return invalidFinal("当前整集成片没有可验证的分段合成清单");
                if (input?.storageKey && input.storageKey !== final.storageKey) return stale();
                if (automatic && (!allowedAutomatic() || automatic.storageKey !== final.storageKey || automatic.renderTaskId !== final.taskId)) return stale();
                if (manifest.some((clip: { targetId: string; nodeId: string; segmentId: string; storageKey: string; generationLogId: string; duration: number }, i: number) => {
                    const live = allTargets.get(formal[i].id);
                    const timing = sourceClipTiming(source, { id: formal[i].id, shotIds: formal[i].shot_ids });
                    return !live || !timing || !archive(clip.storageKey) || clip.targetId !== formal[i].id || clip.nodeId !== live.nodeId || clip.segmentId !== live.segmentId
                        || clip.storageKey !== take(formal[i].id).storageKey || clip.generationLogId !== take(formal[i].id).generationLogId
                        || !clipDurationMatches(clip.duration, Number(live.clip.duration) || 0, archivedDurationSeconds(archive(clip.storageKey)?.durationMs))
                        || Math.abs((Number(live.clip.duration) || 0) - timing.duration) > 0.05;
                })) return invalidFinal("整集成片清单与当前正式镜头或采用版本不一致，请重新合成");
                if (final.taskId ? !sequenceConcatMatches(db.getTask(final.taskId), final.storageKey, manifest)
                    : manifest.length !== 1 || final.storageKey !== manifest[0].storageKey) return invalidFinal("无法验证整集成片合成回执");
                const media = archive(final.storageKey);
                if (!media) return invalidFinal("整集成片文件无法核验");
                try {
                    const proof=finalTechnicalProof(final.taskId ? db.getTask(final.taskId) : null,media);
                    technical=proof && Number(media.width)>0 && Number(media.height)>0
                        && Number(proof.videoDurationMs)>0 && Number(proof.audioDurationMs)>0
                        && Math.abs(Number(proof.videoDurationMs)-proof.durationMs)<=40 && Math.abs(Number(proof.audioDurationMs)-proof.durationMs)<=40
                        ? {state:"recorded",width:media.width ?? undefined,height:media.height ?? undefined,durationMs:proof.durationMs,hasAudio:true}
                        : proof ? {state:"inconsistent"} : {state:"legacy"};
                } catch { technical={state:"inconsistent"}; }
                finalTiming = finalDialoguePlan(source, manifest);
                if (!finalTiming) return invalidFinal("无法建立整集正式对白时间窗");
                entries = [{ targetId: "__final__", storageKey: final.storageKey, generationLogId: final.taskId || "",
                    segmentNumber: 1, plan:finalTiming.plan, reason: "", sha256: media.sha256 || undefined }];
            }
            const eligible = entries.filter(entry => !entry.reason);
            const plannedSegments = entries.map(({ sha256, outdated, ...entry }) => entry);
            const counts = (completed: number) => ({ total: entries.length, eligible: eligible.length, completed, unverified: entries.length - completed });
            const unavailable = (message: string, taskId?: string, progress = 0) => res.json({
                ok: true, state: "unavailable", message, ...context, ...(taskId ? { taskId } : {}),
                ...counts(0), progress, segments: plannedSegments, technical,
            });
            if (taskId && pollTask?.params?.dialogueAuditMode !== context.mode) return stale();
            if (!eligible.length) return taskId ? stale() : unavailable("没有可核对的已归档成片与正式镜头分组");
            const scope = (finalMode ? "clip-audit-final-v2-" : "clip-audit-episode-v3-") + digest([episodeId, frozen,
                entries.map(entry => [entry.targetId, entry.storageKey, entry.generationLogId, entry.sha256, entry.reason])]) + "-";
            const keys = [...new Set(eligible.map(entry => entry.storageKey))];
            const expectedMediaSha256 = Object.fromEntries(keys.map(key => [key, eligible.find(e => e.storageKey === key)!.sha256!]));
            const stillCurrent = () => {
                const now = db.getDramaEpisode(episodeId);
                const latest = db.db.prepare("SELECT revision,draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId);
                if (now?.canvasId !== episode.canvasId || now?.finalResource !== episode.finalResource || now?.finalStale !== episode.finalStale
                    || latest?.revision !== row?.revision || latest?.archived_at !== row?.archived_at || !sameStoredDraft(latest?.draft_json, row?.draft_json)) return false;
                const live = segmentExecutionTargets(now?.canvasId ? readOrderedNodes(db.db, now.canvasId) : undefined, {kind:"episode",id:episodeId});
                return frozen.every(item => {
                    const clip = live.get(item.targetId)?.clip;
                    return String(clip?.resultStorageKey || "") === item.storageKey && String(clip ? selectedH3Take(clip)?.generationLogId || clip.generationLogId || "" : "") === item.generationLogId;
                }) && keys.every(key => db.getMediaFile(key)?.sha256 === expectedMediaSha256[key]);
            };
            const verifyArchives = async () => {
                const invalid = new Set<string>();
                const verified = new Map<string,{identity:string;stamp:string}>();
                // Sequential streaming keeps memory and disk contention bounded for large episodes.
                for (const key of keys) {
                    const media = archive(key);
                    if (!media || media.sha256 !== expectedMediaSha256[key]) { invalid.add(key); continue; }
                    const stamp = archiveStamp(media);
                    if (!stamp || !await archiveMatches(media) || archiveStamp(media) !== stamp) invalid.add(key);
                    else verified.set(key,{identity:archiveIdentity(media),stamp});
                }
                for (const [key,proof] of verified) {
                    const media = archive(key);
                    if (!media || archiveIdentity(media) !== proof.identity || archiveStamp(media) !== proof.stamp) invalid.add(key);
                }
                return invalid;
            };
            // Technical acceptance is independent of ASR: opening the final
            // review can validate the already measured MP4 even without Whisper.
            if (finalMode && !start && !taskId && technical?.state==="recorded") {
                const invalid=await verifyArchives();
                if (!stillCurrent()) return stale();
                technical={...technical,state:invalid.size?"inconsistent":"verified"};
            }
            const ready = async (transcripts: ClipTranscript[], completedTaskId?: string) => {
                const invalid = await verifyArchives();
                if (!stillCurrent()) return stale();
                let completed = 0;
                const segments = plannedSegments.map(entry => {
                    if (entry.reason) return entry;
                    if (invalid.has(entry.storageKey)) return { ...entry, reason: "archive_changed" };
                    const transcript = transcripts.find(item => item?.storageKey === entry.storageKey && item.mediaSha256 === expectedMediaSha256[entry.storageKey] && Array.isArray(item.words)
                        && Number.isFinite(item.durationSeconds) && item.durationSeconds > 0);
                    if (!transcript) return { ...entry, reason: "missing_transcript" };
                    completed++;
                    const report = compareClipDialogue(entry.plan, transcript);
                    if (finalMode) {
                        const plannedDuration = finalTiming!.duration;
                        const mediaDuration = archive(entry.storageKey)?.durationMs;
                        const durationWarning = !mediaDuration || Math.abs(transcript.durationSeconds * 1000 - mediaDuration) > 250
                            || Math.abs(transcript.durationSeconds - plannedDuration) > 0.25;
                        report.note = report.note + ` 整集实际归档 MP4 原声；转录时长 ${transcript.durationSeconds.toFixed(3)} 秒，归档记录 ${mediaDuration == null ? "未知" : (mediaDuration / 1000).toFixed(3) + " 秒"}，计划 ${plannedDuration.toFixed(3)} 秒。听到时间为成片秒数，正式时间窗以各段合成清单时长为偏移，保留段内原镜头时间，不证明实际剪接点。`;
                        if (finalTiming!.discrepancies.length) {
                            report.note += ` ${finalTiming!.discrepancies.length} 段合成时长与分镜计划不一致，后续段时间窗已按合成清单偏移，段内时序需复核。`;
                        }
                        if (durationWarning || finalTiming!.discrepancies.length) {
                            if (durationWarning) report.note += " 实际时长与记录或计划不符，时间窗比对仅供复听，不能证明成片时序正确。";
                            // Preserve actual ASR cues but avoid reporting a timing pass when the clocks cannot be reconciled.
                            if (report.status === "matched" || report.status === "no_dialogue") report.status = "review";
                        }
                    }
                    else if (entries.find(item => item.targetId === entry.targetId)?.outdated) {
                        report.note = "该成片的生成输入已过期；以下比较采用当前制作稿。" + report.note;
                        if (report.status === "matched" || report.status === "no_dialogue") report.status = "review";
                    }
                    const current = allTargets.get(entry.targetId);
                    const repairEvidence = !finalMode && completedTaskId && current && !entries.find(item=>item.targetId===entry.targetId)?.outdated
                        && !row?.archived_at && hasDialogueRepairEvidence(report)
                        ? {taskId:completedTaskId,evidenceToken:dialogueRepairToken(episodeId,entry.targetId,current.nodeId,current.segmentId,row?.revision,entry.generationLogId,entry.storageKey,transcript.mediaSha256,entry.plan,current.clip,completedTaskId,transcript)} : undefined;
                    return { ...entry, report, repairEvidence, ...(finalMode && report.status === "review" || finalMode && report.status === "inconclusive"
                        ? { affectedTargetIds: finalDialogueRepairTargets(finalTiming!,report) } : {}) };
                });
                return res.json({ ok: true, state: "ready", message: invalid.size ? archiveChanged : finalMode ? "已核对整集 MP4 原声" : "已返回分段核对结果", ...context,
                    ...counts(completed), progress: 1, segments, technical: technical && ["recorded","verified"].includes(technical.state) ? {...technical,state:invalid.size?"inconsistent":"verified"} : technical, ...(completedTaskId ? { taskId: completedTaskId } : {}) });
            };
            const runtime = resolveWhisperRuntime();
            const prefix = scope + digest(runtime) + "-";
            const prior = () => db.db.prepare("SELECT id FROM tasks WHERE kind='subtitle-transcribe' AND id GLOB ? ORDER BY created_at DESC,rowid DESC LIMIT 1")
                .get(prefix + "*") as { id: string } | undefined;
            let task = (latest => latest ? db.getTask(latest.id) : null)(prior());
            if (start) {
                if (automatic && !allowedAutomatic()) return stale();
                if ((!automatic || !task) && task?.status !== "succeeded" && !(task && transcriber.isExecuting(task.id))) {
                    const invalid = await verifyArchives();
                    if (!stillCurrent() || !allowedAutomatic()) return stale();
                    if (invalid.size) return res.json({ok:true,state:"unavailable",message:archiveChanged,...context,...counts(0),progress:0,segments:plannedSegments.map(entry=>invalid.has(entry.storageKey)?{...entry,reason:"archive_changed"}:entry)});
                    // Serialize only the final synchronous automatic admission with
                    // the SQLite writer. Two Backend instances must not start the
                    // same idempotent ASR task in separate worker maps.
                    if (automatic) db.db.exec("BEGIN IMMEDIATE");
                    let failed = false;
                    try {
                        const latest = prior();
                        task = latest ? db.getTask(latest.id) : null;
                        if ((!automatic || !task) && task?.status !== "succeeded" && !(task && transcriber.isExecuting(task.id))) {
                            const local = capability(runtime);
                            if (!local.available || !local.modelPath) return unavailable(local.reason || "未找到本地 Whisper 模型，未启动转录");
                            const taskId = task && ["queued", "running"].includes(task.status) ? task.id : prefix + (automatic ? deterministicAutomaticAuditId(automatic.renderTaskId, prefix) : randomUUID());
                            // No new automatic launch once a durable receipt exists, even after
                            // transport loss. Recheck actual authority under the same writer lock.
                            if (!stillCurrent() || !allowedAutomatic()) return stale();
                            // One local Whisper process transcribes all archived takes of this episode.
                            task = transcriber.start({ ...runtime, storageKeys: keys, expectedMediaSha256,
                                model: path.resolve(local.modelPath) }, taskId);
                            task = db.updateTask(task.id, { params: { dialogueAuditSelection: frozen, dialogueAuditMode: context.mode,
                                ...(automatic ? { automaticRenderTaskId: automatic.renderTaskId } : {}) } });
                        }
                    } catch (error) { failed = true; throw error; }
                    finally { if (automatic) db.db.exec(failed ? "ROLLBACK" : "COMMIT"); }
                }
            } else {
                const id = String(input?.taskId || "");
                if (id) {
                    if (!id.startsWith(scope) || !/^[0-9a-f]{32}-[0-9a-f-]{36}$/.test(id.slice(scope.length)))
                        return res.status(409).json({ ok: false, error: "核对任务与当前成片版本不一致，请重新核对" });
                    task = db.getTask(id);
                }
            }
            if (!task || task.kind !== "subtitle-transcribe") {
                const response = {ok:true,state:"unavailable",message:"点击核对以启动本地转录",...context,...counts(0),progress:0,segments:plannedSegments,technical,canStart:true};
                return res.json(response);
            }
            if (!Array.isArray(task.input.storageKeys) || JSON.stringify(task.input.storageKeys) !== JSON.stringify(keys) || JSON.stringify(task.input.expectedMediaSha256) !== JSON.stringify(expectedMediaSha256)) return stale();
            if (task.status === "succeeded") {
                const transcripts = Array.isArray(task.result?.transcripts) ? task.result.transcripts as ClipTranscript[] : [];
                return await ready(transcripts,task.id);
            }
            if (task.status === "queued" || task.status === "running") {
                if (!transcriber.isExecuting(task.id)) return unavailable("本地转录已中断，请点击核对以恢复同一任务", task.id, task.progress);
                return res.status(202).json({ ok: true, state: "pending", message: finalMode ? "正在转录整集 MP4 原声" : "正在转录采用的分段成片原声", taskId: task.id,
                    ...context, ...counts(0),
                    progress: task.progress || 0, segments: plannedSegments, technical });
            }
            return unavailable(task.error || "本地转录已停止，未得到核对结果", task.id, 1);
        } catch (error) {
            return res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "无法核对成片对白" });
        }
    };
    const url = "/drama/episodes/:episodeId/clips/:targetId/dialogue-audit";
    router.post(url, run);
    router.get(url, run);
    const episodeUrl = "/drama/episodes/:episodeId/dialogue-audit";
    router.post(episodeUrl, episodeRoute);
    router.get(episodeUrl, episodeRoute);
    const finalUrl = "/drama/episodes/:episodeId/final-dialogue-audit";
    router.post(finalUrl, episodeRoute);
    router.get(finalUrl, episodeRoute);
}
