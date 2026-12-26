import type { H3DispatchOutcome } from "../canvas/h3-run-input.js";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import { canvasGenerationCommandSchema, canvasLoopPrepareSchema, type CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";
import { CANVAS_GENERATION_BATCH_PATH, CANVAS_GENERATION_PATH, CANVAS_LOOP_PREPARE_PATH, H3_EXECUTION_PREVIEW_PATH } from "@basketikun/canvas-agent/generation-api";
import { CanvasGenerationService } from "../canvas/generation-service.js";

/**
 * 批量提交：同一个 command（模型、档位、任务模式都相同）加一组 (nodeId, segmentId)。
 * 制作台「全选 18 段生成视频」原本要发 18 次请求、每段各解一次整张画布，是后端被占满的主因；
 * 合成一次请求后画布读取与 HTTP 往返都只发生一次，单段失败仍逐条回报，不整批失败。
 */
const batchSubmitSchema = z.object({
    command: canvasGenerationCommandSchema,
    targets: z.array(z.object({ nodeId: z.string().min(1), segmentId: z.string().min(1) }).strict()).min(1).max(200),
}).strict();

function generationErrorBody(error: unknown) {
    const details = error && typeof error === "object" ? error as Record<string, unknown> : {};
    return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(typeof details.code === "string" ? { code: details.code } : {}),
        ...(typeof details.taskId === "string" ? { taskId: details.taskId } : {}),
        ...(Array.isArray(details.issues) ? { issues: details.issues } : {}),
        ...(Array.isArray(details.diagnostics) ? { diagnostics: details.diagnostics } : {}),
        ...(details.preview ? { preview: details.preview } : {}),
    };
}

/** 画布生成唯一 HTTP 入口；所有来源都提交同一份 command。 */
export function registerCanvasGenerationRoutes(router: Router, service: CanvasGenerationService) {
    const submit = async (req: Request, res: Response, command: CanvasGenerationCommand) => {
        try {
            const result = await service.start(command);
            res.status(result.task ? 201 : 202).json({ ok: true, ...result });
        } catch (error) {
            res.status(400).json(generationErrorBody(error));
        }
    };
    router.post(CANVAS_GENERATION_PATH, (req: Request, res: Response) => {
        const parsed = canvasGenerationCommandSchema.safeParse(req.body || {});
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "command"}: ${issue.message}`).join("; ") });
            return;
        }
        return submit(req, res, parsed.data as CanvasGenerationCommand);
    });
    router.post(CANVAS_GENERATION_BATCH_PATH, async (req: Request, res: Response) => {
        const parsed = batchSubmitSchema.safeParse(req.body || {});
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
            return;
        }
        const tasks: Array<{ outcomes?: H3DispatchOutcome[]; nodeId: string; segmentId: string; segmentIds: string[]; nodeIds: string[]; taskId: string; executor?: string; plans?: number }> = [];
        const failures: Array<{ nodeId: string; segmentId: string; error: string; code?: string; taskId?: string }> = [];
        // 一次请求 → 一个任务：nodeIds + segmentIds 一起交给 runner，计划与画布投影只收口一次。
        const nodeIds: string[] = [];
        const segmentIds: string[] = [];
        for (const target of parsed.data.targets) {
            if (!nodeIds.includes(target.nodeId)) nodeIds.push(target.nodeId);
            if (!segmentIds.includes(target.segmentId)) segmentIds.push(target.segmentId);
        }
        try {
            const result = await service.start({ ...parsed.data.command, nodeId: undefined, nodeIds, segmentId: undefined, segmentIds } as CanvasGenerationCommand,
                { h3BatchTargets: parsed.data.targets });
            const taskId = String((result as { taskId?: string }).taskId || "");
            const executor = (result as { executor?: string }).executor;
            // plans 告诉前端「这次真排队了几段」：全部已完成时是 0，界面要如实说「都已完成、跳过」，
            // 而不是显示成功让用户以为在生成（实测用户点完全选后以为无事发生）。
            const task = (result as { task?: { input?: { runPlan?: { plans?: unknown[]; dispatchOutcomes?: H3DispatchOutcome[] } }; result?: { plans?: unknown[] } } }).task;
            const receipt = task?.input?.runPlan;
            const planned = receipt?.plans ?? task?.result?.plans;
            const byNode = new Map<string, Map<string, H3DispatchOutcome>>();
            for (const outcome of receipt?.dispatchOutcomes ?? []) {
                const clips = byNode.get(outcome.nodeId) ?? new Map<string, H3DispatchOutcome>();
                clips.set(outcome.segmentId, outcome);
                byNode.set(outcome.nodeId, clips);
            }
            const outcomes = Array.isArray(receipt?.dispatchOutcomes)
                ? parsed.data.targets.map(target => byNode.get(target.nodeId)?.get(target.segmentId) ?? { ...target, status: "unconfirmed" as const })
                : undefined;
            const plans = Array.isArray(planned) ? planned.length : undefined;
            tasks.push({ nodeId: nodeIds[0], segmentId: segmentIds[0], segmentIds, nodeIds, taskId, ...(executor ? { executor } : {}), ...(plans !== undefined ? { plans } : {}), ...(outcomes ? { outcomes } : {}) });
        } catch (error) {
            const details = error && typeof error === "object" ? error as Record<string, unknown> : {};
            const issues = Array.isArray(details.diagnostics) ? details.diagnostics : [];
            for (const target of parsed.data.targets) {
                const issue = issues.find(item => item?.nodeId === target.nodeId && item.segmentId === target.segmentId);
                // A reused or otherwise unplanned sibling has no receipt to reclaim.
                // Never copy another Clip's unknown task ID or recovery instruction onto it.
                const unplanned = !issue && issues.length > 0 && details.code === "ENGINE_VIDEO_STATUS_UNVERIFIED";
                const code = issue?.code ?? (unplanned ? "H3_BATCH_NOT_DISPATCHED" : details.code);
                const taskId = issue?.recoveryTaskId ?? issue?.rootCause?.recoveryTaskId;
                failures.push({ ...target, error: issue?.message ?? (unplanned ? "此次批次没有可执行段，本段没有发起生成。" : error instanceof Error ? error.message : String(error)),
                    ...(typeof code === "string" ? { code } : {}), ...(typeof taskId === "string" ? { taskId } : {}) });
            }
        }
        res.status(tasks.length ? 201 : 400).json({ ok: tasks.length > 0, tasks, failures });
    });
    router.post(CANVAS_LOOP_PREPARE_PATH, (req: Request, res: Response) => {
        const parsed = canvasLoopPrepareSchema.safeParse(req.body || {});
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
            return;
        }
        try {
            res.json({ ok: true, ...service.prepareLoopRun(parsed.data) });
        } catch (error) {
            res.status(400).json(generationErrorBody(error));
        }
    });
    router.post(H3_EXECUTION_PREVIEW_PATH, (req: Request, res: Response) => {
        const parsed = canvasGenerationCommandSchema.safeParse(req.body || {});
        if (!parsed.success || parsed.data.operation !== 'h3-run') return void res.status(400).json({ ok: false, error: 'H3 预检需要有效的 h3-run 请求' });
        try {
            const preview = service.previewH3(parsed.data);
            res.json({ ok: true, ...((preview ?? {}) as unknown as Record<string, unknown>) });
        } catch (error) { res.status(410).json(generationErrorBody(error)); }
    });

}
