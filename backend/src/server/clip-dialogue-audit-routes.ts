import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { readOrderedNodes } from "../stores/canvas-project-storage.js";
import type { Request, Response, Router } from "express";
import type { EpisodeProductionService } from "../drama/production.js";
import { segmentExecutionTargets } from "../drama/segment-execution.js";
import { clipAuditScript, compareClipDialogue } from "../drama/clip-dialogue-audit.js";
import { sequenceConcatMatches } from "../drama/final-compose-guards.js";
import { sourceClipTiming } from "../drama/clip-timing.js";
import { audioTranscribeCapability } from "../runtime/audio-transcribe.js";
import { resolveWhisperRuntime, type ClipTranscript, type SubtitleTranscribeBackend } from "../runtime/subtitle-transcribe.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/** Explicit review of the adopted take. GET is always read-only; only POST can start local ASR.
 * No path to the movie generator, subtitle edits, external inference or model downloads. */
export function registerClipDialogueAuditRoutes(router: Router, service: EpisodeProductionService,
    transcriber: Pick<SubtitleTranscribeBackend, "start" | "isExecuting">, capability = audioTranscribeCapability) {
    const run = (req: Request, res: Response) => {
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
            const row = db.db.prepare(`SELECT revision, json_extract(draft_json,'$.director.source') AS source,
                json_extract(draft_json,'$.director.sourceHash') AS sourceHash FROM episode_productions WHERE episode_id=?`)
                .get(episodeId) as { revision: number; source?: string; sourceHash?: string | null } | undefined;
            const script = row?.source ? clipAuditScript(JSON.parse(row.source), targetId) : undefined;
            const context = { sourceHash: row?.sourceHash, revision: row?.revision, storageKey: key, generationLogId, plan: script };
            const unavailable = (message: string) => res.json({ ok: true, state: "unavailable", message, ...context });
            if (!script) return unavailable("无可核对的正式镜头分组或时长");
            const media = db.getMediaFile(key);
            if (!media || !media.mimeType?.startsWith("video/") || !media.sha256) return unavailable("成片未归档为可识别的视频，无法核对");
            const file = statSync(media.filePath, { throwIfNoEntry: false });
            if (!file?.isFile() || !file.size) return unavailable("成片文件已不在归档位置，无法回听核对");
            const ready = (transcript?: ClipTranscript) => {
                const report = compareClipDialogue(script, transcript);
                if (target.clip.inputOutdated === true) report.note = "该成片的生成输入已过期；以下比较采用当前制作稿。" + report.note;
                return res.json({ ok: true, state: "ready", message: "已按当前制作稿核对", ...context, report });
            };
            if (!script.length || script.every(line => line.crossBoundary)) return ready();
            // Previous results used track-relative audio, which could lose the opening delay.
            const scope = "clip-audit-v2-" + digest([episodeId, targetId, key, media.sha256]) + "-";
            let task;
            if (start) {
                const runtime = resolveWhisperRuntime();
                const prefix = scope + digest(runtime) + "-";
                const prior = db.db.prepare("SELECT id FROM tasks WHERE kind='subtitle-transcribe' AND id GLOB ? ORDER BY created_at DESC,rowid DESC LIMIT 1")
                    .get(prefix + "*") as { id: string } | undefined;
                task = prior ? db.getTask(prior.id) : null;
                if (task?.status !== "succeeded" && !(task && transcriber.isExecuting(task.id))) {
                    const local = capability(runtime);
                    if (!local.available || !local.modelPath) return unavailable(local.reason || "未找到本地 Whisper 模型，未启动转录");
                    const taskId = task && ["queued", "running"].includes(task.status) ? task.id : prefix + randomUUID();
                    // Whisper accepts an absolute checkpoint as --model; this branch cannot fall back to downloading a model by name.
                    task = transcriber.start({ ...runtime, storageKeys: [key], model: path.resolve(local.modelPath) }, taskId);
                }
            } else {
                const id = String(input.taskId);
                if (!id.startsWith(scope) || !/^[0-9a-f]{32}-[0-9a-f-]{36}$/.test(id.slice(scope.length))) return stale();
                task = db.getTask(id);
            }
            if (!task || task.kind !== "subtitle-transcribe" || !Array.isArray(task.input.storageKeys)
                || task.input.storageKeys.length !== 1 || task.input.storageKeys[0] !== key) return stale();
            if (task.status === "succeeded") {
                const transcripts = task.result?.transcripts;
                const transcript: ClipTranscript | undefined = Array.isArray(transcripts) ? transcripts.find(t => t?.storageKey === key) : undefined;
                return transcript && Array.isArray(transcript.words) ? ready(transcript) : unavailable("转录任务未返回本段词级证据");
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
    const episodeRoute = (req: Request, res: Response) => {
        const episodeId = String(req.params.episodeId);
        const start = req.method === "POST", input = start ? req.body : req.query;
        try {
            const db = service.storageDatabase();
            const episode = db.getDramaEpisode(episodeId);
            if (!episode) return res.status(404).json({ ok: false, error: "未找到分集" });
            const nodes = episode.canvasId ? readOrderedNodes(db.db, episode.canvasId) : undefined;
            const allTargets = segmentExecutionTargets(nodes, { kind: "episode", id: episodeId });
            const row = db.db.prepare(`SELECT revision, json_extract(draft_json,'$.director.source') AS source,
                json_extract(draft_json,'$.director.sourceHash') AS sourceHash,
                json_extract(draft_json,'$.director.workflow.finalResource') AS finalResource
                FROM episode_productions WHERE episode_id=?`)
                .get(episodeId) as { revision: number; source?: string; sourceHash?: string | null; finalResource?: string } | undefined;
            const source = row?.source ? JSON.parse(row.source) : undefined;
            const formal: Array<{ id: string; shot_ids: string[] }> = Array.isArray(source?.segments) ? source.segments : [];
            const finalMode = req.path.endsWith("/final-dialogue-audit");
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
                    : !selected.has(g.id) ? "not_requested" : !plan ? "no_plan" : !plan.length ? "no_dialogue"
                    : plan.every(line => line.crossBoundary) ? "cross_boundary" : "";
                return { ...live, segmentNumber: i + 1, plan: plan ?? [], reason, sha256: media?.sha256 || undefined,
                    outdated: allTargets.get(g.id)?.clip.inputOutdated === true };
            });
            const final = row?.finalResource ? JSON.parse(row.finalResource) : undefined;
            const context = { sourceHash: row?.sourceHash, revision: row?.revision, mode: finalMode ? "final" : "segments" };
            const invalidFinal = (message: string) => res.json({ ok: true, state: "unavailable", message, ...context,
                total: 0, completed: 0, eligible: 0, progress: 0, segments: [] });
            if (finalMode) {
                const manifest = final?.clipManifest?.clips;
                if (!final?.storageKey || (episode.finalResource && episode.finalResource !== final.storageKey) || episode.finalStale || final.stale || final.clipManifest?.version !== 1 || !Array.isArray(manifest)
                    || !formal.length || manifest.length !== formal.length) return invalidFinal("当前整集成片没有可验证的分段合成清单");
                if (input?.storageKey && input.storageKey !== final.storageKey) return stale();
                if (manifest.some((clip: { targetId: string; nodeId: string; segmentId: string; storageKey: string; generationLogId: string; duration: number }, i: number) => {
                    const live = allTargets.get(formal[i].id);
                    const timing = sourceClipTiming(source, { id: formal[i].id, shotIds: formal[i].shot_ids });
                    return !live || !timing || clip.targetId !== formal[i].id || clip.nodeId !== live.nodeId || clip.segmentId !== live.segmentId
                        || clip.storageKey !== take(formal[i].id).storageKey || clip.generationLogId !== take(formal[i].id).generationLogId
                        || clip.duration !== (Number(live.clip.duration) || 0)
                        || Math.abs(clip.duration - timing.shots.reduce((sum, shot) => sum + shot.duration, 0)) > 0.05;
                })) return invalidFinal("整集成片清单与当前正式镜头或采用版本不一致，请重新合成");
                if (final.taskId ? !sequenceConcatMatches(db.getTask(final.taskId), final.storageKey, manifest)
                    : manifest.length !== 1 || final.storageKey !== manifest[0].storageKey) return invalidFinal("无法验证整集成片合成回执");
                const media = archive(final.storageKey);
                if (!media) return invalidFinal("整集成片文件无法核验");
                const shotIds = formal.flatMap(g => g.shot_ids);
                if (new Set(shotIds).size !== shotIds.length) return invalidFinal("整集镜头清单重复");
                const plan = clipAuditScript({ ...source, segments: [{ id: "__final__", shot_ids: shotIds }] }, "__final__");
                if (!plan) return invalidFinal("无法建立整集正式对白时间窗");
                entries = [{ targetId: "__final__", storageKey: final.storageKey, generationLogId: final.taskId || "",
                    segmentNumber: 1, plan, reason: plan.length ? "" : "no_dialogue", sha256: media.sha256 || undefined }];
            }
            const eligible = entries.filter(entry => !entry.reason);
            const plannedSegments = entries.map(({ sha256, outdated, ...entry }) => entry);
            const counts = (completed: number) => ({ total: entries.length, eligible: eligible.length, completed, unverified: entries.length - completed });
            const unavailable = (message: string, taskId?: string, progress = 0) => res.json({
                ok: true, state: "unavailable", message, ...context, ...(taskId ? { taskId } : {}),
                ...counts(0), progress, segments: plannedSegments,
            });
            if (taskId && pollTask?.params?.dialogueAuditMode !== context.mode) return stale();
            if (!eligible.length) return taskId ? stale() : unavailable("没有可核对的已归档成片与正式台词");
            const scope = (finalMode ? "clip-audit-final-v1-" : "clip-audit-episode-v2-") + digest([episodeId, frozen,
                entries.map(entry => [entry.targetId, entry.storageKey, entry.generationLogId, entry.sha256, entry.reason])]) + "-";
            const keys = [...new Set(eligible.map(entry => entry.storageKey))];
            const ready = (transcripts: ClipTranscript[]) => {
                let completed = 0;
                const segments = plannedSegments.map(entry => {
                    if (entry.reason) return entry;
                    const transcript = transcripts.find(item => item?.storageKey === entry.storageKey && Array.isArray(item.words)
                        && Number.isFinite(item.durationSeconds) && item.durationSeconds > 0);
                    if (!transcript) return { ...entry, reason: "missing_transcript" };
                    completed++;
                    const report = compareClipDialogue(entry.plan, transcript);
                    if (finalMode) {
                        const plannedDuration = final.clipManifest.clips.reduce((sum: number, clip: { duration: number }) => sum + clip.duration, 0);
                        const mediaDuration = archive(entry.storageKey)?.durationMs;
                        const durationWarning = !mediaDuration || Math.abs(transcript.durationSeconds * 1000 - mediaDuration) > 250
                            || Math.abs(transcript.durationSeconds - plannedDuration) > 0.25;
                        report.note = `整集实际归档 MP4 原声；转录时长 ${transcript.durationSeconds.toFixed(3)} 秒，归档记录 ${mediaDuration == null ? "未知" : (mediaDuration / 1000).toFixed(3) + " 秒"}，计划 ${plannedDuration.toFixed(3)} 秒。听到时间为成片秒数，正式时间窗按合成清单计划时长计算，不能证明实际剪接点。`;
                        if (durationWarning) {
                            report.note += " 实际时长与记录或计划不符，时间窗比对仅供复听，不能证明成片时序正确。";
                            // Preserve actual ASR cues but avoid reporting a timing pass when the clocks cannot be reconciled.
                            if (report.status === "matched") report.status = "review";
                        }
                    }
                    else if (entries.find(item => item.targetId === entry.targetId)?.outdated) report.note = "该成片的生成输入已过期；以下比较采用当前制作稿。" + report.note;
                    return { ...entry, report };
                });
                return res.json({ ok: true, state: "ready", message: finalMode ? "已核对整集 MP4 原声" : "已返回分段核对结果", ...context,
                    ...counts(completed), progress: 1, segments });
            };
            const runtime = resolveWhisperRuntime();
            const prefix = scope + digest(runtime) + "-";
            const prior = db.db.prepare("SELECT id FROM tasks WHERE kind='subtitle-transcribe' AND id GLOB ? ORDER BY created_at DESC,rowid DESC LIMIT 1")
                .get(prefix + "*") as { id: string } | undefined;
            let task = prior ? db.getTask(prior.id) : null;
            if (start) {
                if (task?.status !== "succeeded" && !(task && transcriber.isExecuting(task.id))) {
                    const local = capability(runtime);
                    if (!local.available || !local.modelPath) return unavailable(local.reason || "未找到本地 Whisper 模型，未启动转录");
                    const taskId = task && ["queued", "running"].includes(task.status) ? task.id : prefix + randomUUID();
                    // One local Whisper process transcribes all archived takes of this episode.
                    task = transcriber.start({ ...runtime, storageKeys: keys,
                        model: path.resolve(local.modelPath) }, taskId);
                    task = db.updateTask(task.id, { params: { dialogueAuditSelection: frozen, dialogueAuditMode: context.mode } });
                }
            } else {
                const id = String(input?.taskId || "");
                if (id) {
                    if (!id.startsWith(scope) || !/^[0-9a-f]{32}-[0-9a-f-]{36}$/.test(id.slice(scope.length)))
                        return res.status(409).json({ ok: false, error: "核对任务与当前成片版本不一致，请重新核对" });
                    task = db.getTask(id);
                }
            }
            if (!task || task.kind !== "subtitle-transcribe") return unavailable("点击核对以启动本地转录");
            if (!Array.isArray(task.input.storageKeys) || JSON.stringify(task.input.storageKeys) !== JSON.stringify(keys)) return stale();
            if (task.status === "succeeded") {
                const transcripts = Array.isArray(task.result?.transcripts) ? task.result.transcripts as ClipTranscript[] : [];
                return ready(transcripts);
            }
            if (task.status === "queued" || task.status === "running") {
                if (!transcriber.isExecuting(task.id)) return unavailable("本地转录已中断，请点击核对以恢复同一任务", task.id, task.progress);
                return res.status(202).json({ ok: true, state: "pending", message: finalMode ? "正在转录整集 MP4 原声" : "正在转录采用的分段成片原声", taskId: task.id,
                    ...context, ...counts(0),
                    progress: task.progress || 0, segments: plannedSegments });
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
