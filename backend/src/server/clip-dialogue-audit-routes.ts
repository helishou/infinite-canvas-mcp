import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { readOrderedNodes } from "../stores/canvas-project-storage.js";
import type { Request, Response, Router } from "express";
import type { EpisodeProductionService } from "../drama/production.js";
import { segmentExecutionTargets } from "../drama/segment-execution.js";
import { clipAuditScript, compareClipDialogue } from "../drama/clip-dialogue-audit.js";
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
    const url = "/drama/episodes/:episodeId/clips/:targetId/dialogue-audit";
    router.post(url, run);
    router.get(url, run);
}
