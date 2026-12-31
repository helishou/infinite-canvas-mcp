import { directingRulesSchema } from "@basketikun/canvas-agent/drama/directing-rules";
import { SCRIPT_REVIEW_SUFFIX, scriptReviewDecisionSchema as reviewDecisionSchema } from "@basketikun/canvas-agent/drama/pipeline-api";
import type { Router } from "express";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { dramaBibleSchema, dramaOutlineDetailSchema, dramaProductionPlanSchema, dramaTopicSchema, episodeHasScript, readEpisodeStoryBeats, modelEpisodeGroupSchema, type ModelEpisodeGroup } from "@basketikun/canvas-agent/drama/production-contract";
import { EPISODE_SOURCE_CHARS } from "@basketikun/canvas-agent/drama/chapter-episodes";
import { deriveEpisodeProductionStage, dramaNextAction, dramaStageStates, renderDramaStageContext, type DramaStageEpisode } from "@basketikun/canvas-agent/drama/stage-contract";
import { freshestStageActivity } from "../drama/stage-activity.js";
import { learnedRulesCompact } from "../drama/learned-rules.js";
import { EpisodeProductionService } from "../drama/production.js";
import { PipelineStore } from "../drama/pipeline-store.js";
import { missingChapters, proposeEpisodeGrouping, type GroupingChapter } from "../drama/episode-grouping.js";
import type { BackendEventBus } from "../events.js";

import type { BackendDatabase, SourceChapter, EpisodePlanningState, PlannedEpisode, DramaEpisode } from "../db.js";
import type { Stores } from "../stores/types.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { dramaOutlineSteps, proposeDramaOutlineStep, proposeEpisodeScript, assertEpisodeSourceWithinLimit } from "../drama/outline-proposal.js";
import { proposeTopicFromSource } from "../drama/topic-proposal.js";

const proposalBodySchema = z.object({
    step: z.enum(dramaOutlineSteps),
    model: z.string().trim().max(200).optional(),
    instruction: z.string().trim().max(2000).optional(),
}).strict();

/**
 * 剧目级大纲生成：一步一次请求，只返回候选文本。
 * 写入仍然走既有的剧目规划保存（upsertCanvasFolder + productionPlan），这里不落库、不改真值。
 */
/** 「粘贴剧本 → 自动填好选题」：创建前就能用，所以挂在 /drama/topic-proposal（不带 dramaId）。 */
const topicProposalSchema = z.object({
    source: z.string().min(1).max(400000),
    model: z.string().max(200).optional(),
    instruction: z.string().max(2000).optional(),
}).strict();

export function registerDramaTopicProposalRoute(router: Router, stores: Pick<Stores, "settings">) {
    router.post("/drama/topic-proposal", async (req, res) => {
        const parsed = topicProposalSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        if (parsed.data.source.replace(/\s/g, "").length < 100) return void res.status(400).json({ ok: false, error: "原剧本太短（至少 100 字），或者直接手填选题" });
        try {
            const result = await proposeTopicFromSource(stores, parsed.data);
            res.json({ ok: true, ...result });
        } catch (error) {
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });
}

export function registerDramaPlanningRoutes(router: Router, db: BackendDatabase, stores: Pick<Stores, "settings">, base = "/drama/:dramaId/planning") {
    router.post<Record<string, string>>(`${base}/outline-proposal`, async (req, res) => {
        const parsed = proposalBodySchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        const folder = db.listCanvasFolders(String(req.params.dramaId))[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        const plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
        const controller = new AbortController();
        res.once("close", () => { if (!res.writableEnded) controller.abort(); });
        try {
            // 大纲生成的原文真值只读 source_chapters（整剧合集），不再读 production_plan_json.sourceScript 旧副本；
            // 老剧目章节表为空时回退旧副本（仅此一次切章落表，之后只读章节表）——见 sourcedChapters 的回退策略。
            const chapters = db.listSourceChapters(folder.id);
            const source = chapters.length
                ? chapters.map((chapter) => chapter.body).filter(Boolean).join("\n\n")
                : plan.sourceScript;
            const result = await proposeDramaOutlineStep(stores, {
                step: parsed.data.step,
                source,
                plan,
                outline: String(folder.outline || ""),
                name: String(folder.name || ""),
                model: parsed.data.model,
                instruction: parsed.data.instruction,
                signal: controller.signal,
            });
            res.json({ ok: true, step: parsed.data.step, ...result });
        } catch (error) {
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });
}

/** 拆章口径必须与前端 studio-chapter-picker / planning-source-tab 完全一致，否则章序号对不上。 */
const NOVEL_MAX_CHARS = 3000;
/** 影策 submitPlan 的批次上限：每批 ≤12 章 / ≤30000 字。 */
const PLAN_BATCH_MAX_CHAPTERS = 12;
const PLAN_BATCH_MAX_CHARS = 30000;

type PlanFolder = { id: string; name?: string | null; productionPlan?: unknown; updatedAt?: string };

/**
 * 章节真值只读 source_chapters。老剧目回退策略：章节表为空且旧副本 sourceScript 非空时，
 * 用旧副本一次性切章落表（syncSourceChapters），之后只读章节表，旧副本留档不再读；
 * 章节表与旧副本都为空时返回 []，由调用方报「先填原剧本」。
 */
function sourcedChapters(db: BackendDatabase, folder: PlanFolder, plan: { sourceScript: string; sourceSplit: { excluded: number[]; maxChars: number }; episodeMode?: string }): SourceChapter[] {
    const existing = db.listSourceChapters(folder.id);
    if (existing.length) return existing;
    if (!plan.sourceScript.trim()) return [];
    return db.syncSourceChapters(folder.id, plan.sourceScript, {
        excluded: plan.sourceSplit?.excluded || [],
        maxChars: Number(plan.sourceSplit?.maxChars) || NOVEL_MAX_CHARS,
    }, plan.episodeMode || "chapter").chapters;
}

/** 游标之后的一批章节：≤12 章 / ≤30000 字，与影策分批 enqueue 同口径。 */
function batchWindow(state: EpisodePlanningState, chapters: readonly SourceChapter[]) {
    const pending = chapters.filter((chapter) => chapter.chapterIndex >= state.planCursor);
    const picked: SourceChapter[] = [];
    let chars = 0;
    for (const chapter of pending) {
        if (picked.length >= state.batchChapters || picked.length >= PLAN_BATCH_MAX_CHAPTERS) break;
        if (picked.length > 0 && chars + chapter.body.length > Math.min(state.batchChars, PLAN_BATCH_MAX_CHARS)) break;
        picked.push(chapter);
        chars += chapter.body.length;
    }
    const nextCursor = picked.length ? Math.max(...picked.map((chapter) => chapter.chapterIndex)) + 1 : state.planCursor;
    return { chapters: picked, chars, nextCursor, done: picked.length === 0 };
}

function groupingChapter(chapter: SourceChapter): GroupingChapter {
    return { index: chapter.chapterIndex, title: chapter.title, text: chapter.body };
}

const episodeGroupingPreviewSchema = z.object({
    model: z.string().trim().max(200).optional(),
    instruction: z.string().trim().max(2000).optional(),
}).strict();

const confirmedGroupSchema = z.object({
    title: z.string().trim().min(1).max(200),
    chapters: z.array(z.number().int().min(1)).min(1),
    synopsis: z.string().trim().min(1).max(20000),
    hook: z.string().max(500).optional().default(""),
    cliffhanger: z.string().max(500).optional().default(""),
}).strict();

const episodeGroupingApplySchema = z.object({
    groups: z.array(confirmedGroupSchema).min(1),
    expectedUpdatedAt: z.string().trim().min(1).optional(),
}).strict();

function groupKey(chapters: readonly number[], title: string) {
    return `${[...chapters].sort((left, right) => left - right).join(",")}|${String(title).trim()}`;
}

type ConfirmedGroup = z.infer<typeof confirmedGroupSchema>;
type AppliedGroup = ConfirmedGroup & { episodeNumber: number };

type GroupingCommit =
    | { ok: true; replayed: boolean; episodes: DramaEpisode[]; groups: AppliedGroup[]; updatedAt: string; planCursor: number; planDone: boolean; lastChapterIndex: number }
    | { ok: false; status: number; error: string };

/**
 * 单批分集的「校验 + 单事务建集」：apply 路由与服务端自动连跑共用这一份，
 * 保证手动确认和自动规划走完全相同的游标/CAS/幂等/完成锁语义。
 */
function commitGroupingBatch(
    db: BackendDatabase,
    events: BackendEventBus,
    folder: PlanFolder,
    groups: readonly ConfirmedGroup[],
    expectedUpdatedAt?: string,
): GroupingCommit {
    const plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
    const state = db.getEpisodePlanningState(folder.id);
    if (!state) return { ok: false, status: 400, error: "分集规划状态未初始化" };
    // 完成后只读已锁定章节 IR（供幂等重放比对），绝不重算原文。
    const chapters = state.planDone ? db.listSourceChapters(folder.id) : sourcedChapters(db, folder, plan);
    const byIndex = new Map(chapters.map((chapter) => [chapter.chapterIndex, chapter]));
    const invalid = groups.flatMap((group) => group.chapters.filter((number) => !byIndex.has(number)));
    if (invalid.length) return { ok: false, status: 400, error: `分组包含不在本次选章里的章序号：${[...new Set(invalid)].join("、")}` };

    const existing = db.listDramaEpisodes(folder.id);
    const existingByNumber = new Map(existing.map((item) => [item.episodeNumber, item]));
    const priorNumbers = new Map<string, number>();
    for (const entry of plan.modelEpisodeGroups) if (entry.episodeNumber) priorNumbers.set(groupKey(entry.chapters, entry.title), entry.episodeNumber);

    const covered = groups.flatMap((group) => group.chapters);
    const maxCovered = covered.reduce((max, number) => Math.max(max, number), 0);
    const minCovered = covered.length ? covered.reduce((min, number) => Math.min(min, number), Infinity) : 0;
    const set = new Set(covered);
    let contiguous = covered.length > 0;
    for (let index = minCovered; index <= maxCovered; index += 1) if (!set.has(index)) contiguous = false;
    const mapped = groups.map((group) => {
        const number = priorNumbers.get(groupKey(group.chapters, group.title));
        return { number, episode: number ? existingByNumber.get(number) : undefined, group };
    });
    // 重放：分组映回已写入的集号且覆盖到已推进的游标位置 → 原样返回，不推进游标、不改库。
    const isReplay = state.planCursor > 0 && maxCovered >= state.planCursor - 1 && contiguous && mapped.every(({ number, episode, group }) => {
        if (!number || !episode) return false;
        const wantIds = [...group.chapters].sort((left, right) => left - right).map((index) => byIndex.get(index)!.id);
        return episode.title === group.title.trim().slice(0, 60)
            && JSON.stringify([...episode.chapterIds].sort()) === JSON.stringify([...wantIds].sort());
    });
    if (isReplay) {
        return {
            ok: true, replayed: true, episodes: mapped.map((item) => item.episode!),
            groups: groups.map((group, index) => ({ ...group, episodeNumber: mapped[index].number! })),
            updatedAt: String(folder.updatedAt || ""), planCursor: state.planCursor, planDone: state.planDone, lastChapterIndex: state.lastChapterIndex,
        };
    }
    if (state.planDone) return { ok: false, status: 409, error: "分集已完成，不能修改分集结果" };

    const window = batchWindow(state, chapters);
    const windowIndices = new Set(window.chapters.map((chapter) => chapter.chapterIndex));
    const missing = missingChapters(groups, [...windowIndices]);
    if (missing.length) return { ok: false, status: 400, error: `确认的分组没有覆盖当前批次章节：第 ${missing.join("、")} 章` };
    const extra = [...new Set(covered.filter((number) => !windowIndices.has(number)))];
    if (extra.length) return { ok: false, status: 400, error: `分组包含不属于当前批次的章序号：第 ${extra.join("、")} 章，请重新预览` };

    const used = new Set(existing.map((item) => item.episodeNumber));
    let nextNumber = 1;
    while (used.has(nextNumber)) nextNumber += 1;
    const snapshot = groups.map((group) => {
        const episodeNumber = nextNumber;
        nextNumber += 1;
        used.add(episodeNumber);
        return { ...group, title: group.title.slice(0, 200), episodeNumber };
    });
    const planned: PlannedEpisode[] = snapshot.map((group) => {
        const sorted = [...group.chapters].sort((left, right) => left - right);
        const text = sorted.map((index) => byIndex.get(index))
            .filter((chapter): chapter is SourceChapter => Boolean(chapter))
            .map((chapter) => `【章】${chapter.title}\n${chapter.body}`).join("\n\n");
        return {
            episodeNumber: group.episodeNumber!, title: group.title.slice(0, 60),
            synopsis: text.length > EPISODE_SOURCE_CHARS ? text.slice(0, EPISODE_SOURCE_CHARS) : text,
            hook: group.hook, cliffhanger: group.cliffhanger,
            chapterIds: sorted.map((index) => byIndex.get(index)!.id), chapterIndices: sorted,
        };
    });
    const mergedGroups = [
        ...plan.modelEpisodeGroups.filter((entry) => !snapshot.some((group) => groupKey(group.chapters, group.title) === groupKey(entry.chapters, entry.title))),
        ...snapshot,
    ];
    const savedPlan = dramaProductionPlanSchema.parse({ ...plan, episodeMode: "auto", modelEpisodeGroups: mergedGroups });
    try {
        const result = db.applyPlanBatch({
            dramaId: folder.id, expectedCursor: state.planCursor, lastChapterIndex: state.lastChapterIndex,
            groups: planned, planJson: savedPlan, expectedUpdatedAt: expectedUpdatedAt || folder.updatedAt,
        });
        result.episodes.forEach((episode) => events.publish({ type: "drama-episode.updated", entityId: episode.id, payload: episode }));
        return {
            ok: true, replayed: false, episodes: result.episodes, groups: snapshot,
            updatedAt: String(db.listCanvasFolders(folder.id)[0]?.updatedAt || ""),
            planCursor: result.nextCursor, planDone: result.planDone, lastChapterIndex: state.lastChapterIndex,
        };
    } catch (error) {
        return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
    }
}

/** proposer 可注入，便于单测模拟「中间批次中断」而不依赖真实文本模型。 */
export type EpisodeGroupingProposer = (input: Parameters<typeof proposeEpisodeGrouping>[1]) => Promise<{ groups: ModelEpisodeGroup[]; model: string }>;

export type AutoPlanOutcome = {
    ok: boolean;
    status?: number;
    error?: string;
    message?: string;
    dramaId: string;
    planCursor: number;
    planDone: boolean;
    lastChapterIndex: number;
    batches: Array<{ index: number; model: string; cursor: number; nextCursor: number; episodeNumbers: number[] }>;
    episodes: DramaEpisode[];
};

/** 自动连跑的默认每批上限：防止异常游标把服务端锁死在死循环里。 */
const AUTO_PLAN_MAX_BATCHES = 500;

/**
 * 服务端一次触发把所有批次规划完：每批先走 proposeEpisodeGrouping（LLM），
 * 再走与手动 apply 完全相同的 commitGroupingBatch（单事务 CAS）。
 * 中断/报错时已完成的批次各自完整落库且游标已推进，未完成的批次不落库，
 * 因此不会出现「半套集」；再次调用从游标继续，完成后重复调用直接返回完成态。
 */
export async function autoPlanAllBatches(
    db: BackendDatabase,
    events: BackendEventBus,
    stores: Pick<Stores, "settings">,
    dramaId: string,
    input: { model?: string; instruction?: string; signal?: AbortSignal; maxBatches?: number } = {},
    propose: EpisodeGroupingProposer = (args) => proposeEpisodeGrouping(stores, args),
): Promise<AutoPlanOutcome> {
    const maxBatches = Math.max(1, Math.min(Number(input.maxBatches) || AUTO_PLAN_MAX_BATCHES, AUTO_PLAN_MAX_BATCHES));
    const batches: AutoPlanOutcome["batches"] = [];
    const outcome = (ok: boolean, extra: { status?: number; error?: string; message?: string } = {}): AutoPlanOutcome => {
        const current = db.getEpisodePlanningState(dramaId);
        return {
            ok, ...extra, dramaId,
            planCursor: current?.planCursor ?? 0, planDone: Boolean(current?.planDone),
            lastChapterIndex: current?.lastChapterIndex ?? 0,
            batches, episodes: db.listDramaEpisodes(dramaId),
        };
    };
    let folder = db.listCanvasFolders(dramaId)[0];
    if (!folder) return outcome(false, { status: 404, error: "剧目不存在" });
    let plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
    if (!plan.sourceScript.trim() && !db.listSourceChapters(dramaId).length) return outcome(false, { status: 400, error: "先把「原剧本」填上，再来自动规划分集" });
    if (db.getEpisodePlanningState(dramaId)?.planDone) {
        return outcome(true, { message: "全部分集已完成，分集结果已锁定" });
    }
    try {
        for (let index = 0; index < maxBatches; index += 1) {
            if (input.signal?.aborted) return outcome(false, { status: 400, error: "自动规划已中断，请重新触发（会从当前游标继续）" });
            folder = db.listCanvasFolders(dramaId)[0] || folder;
            plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
            // 首次自动规划也会落稳定章节 ID 与游标；指纹不变时直接复用 IR，绝不重算原文。
            const chapters = sourcedChapters(db, folder, plan);
            const state = db.getEpisodePlanningState(dramaId)!;
            if (state.planDone) break;
            const window = batchWindow(state, chapters);
            if (window.done) break;
            const existing = db.listDramaEpisodes(dramaId);
            const startNumber = existing.reduce((max, item) => Math.max(max, item.episodeNumber), 0) + 1;
            const previousCliffhanger = plan.modelEpisodeGroups.at(-1)?.cliffhanger || "";
            let proposed: { groups: ModelEpisodeGroup[]; model: string };
            try {
                proposed = await propose({
                    name: String(folder.name || ""),
                    chapters: window.chapters.map(groupingChapter),
                    startNumber, previousCliffhanger,
                    model: input.model, instruction: input.instruction, signal: input.signal,
                });
            } catch (error) {
                return outcome(false, { status: 400, error: `第 ${index + 1} 批分集规划失败：${error instanceof Error ? error.message : String(error)}` });
            }
            const groups: ConfirmedGroup[] = proposed.groups.map(({ title, chapters: indices, synopsis, hook, cliffhanger }) => ({ title, chapters: indices, synopsis, hook, cliffhanger }));
            const commit = commitGroupingBatch(db, events, folder, groups, folder.updatedAt);
            if (!commit.ok) return outcome(false, { status: commit.status, error: commit.error });
            batches.push({
                index: index + 1, model: proposed.model, cursor: state.planCursor, nextCursor: commit.planCursor,
                episodeNumbers: commit.episodes.map((episode) => episode.episodeNumber),
            });
            if (commit.planDone) break;
        }
    } catch (error) {
        // 意外异常（切章/事务冲突等）：已提交批次仍完整，游标以库内真值返回。
        return outcome(false, { status: 409, error: `自动规划中断：${error instanceof Error ? error.message : String(error)}` });
    }
    const final = db.getEpisodePlanningState(dramaId);
    if (!final?.planDone) {
        return outcome(false, {
            status: 409,
            error: `自动规划在 ${maxBatches} 批内未完成（游标 ${final?.planCursor ?? 0}/${final?.lastChapterIndex ?? 0}），可重新触发从当前游标继续`,
        });
    }
    return outcome(true, { message: `全部分集已自动规划完成（共 ${batches.length} 批，游标 ${final.planCursor}/${final.lastChapterIndex}），分集结果已锁定` });
}

/**
 * 模型自动分集（强一致）：预览按游标取一批 ≤12 章/30000 字；确认后单事务 CAS 建集。
 * 章节 ID 首次切章落 source_chapters 长期复用；plan_done 后拒绝任何分集结果改动。
 */
export function registerDramaEpisodeGroupingRoutes(router: Router, db: BackendDatabase, stores: Pick<Stores, "settings">, events: BackendEventBus, base = "/drama/:dramaId/planning") {
    router.post<Record<string, string>>(`${base}/episode-grouping-preview`, async (req, res) => {
        const parsed = episodeGroupingPreviewSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        const folder = db.listCanvasFolders(String(req.params.dramaId))[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        const plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
        if (!plan.sourceScript.trim() && !db.listSourceChapters(folder.id).length) return void res.status(400).json({ ok: false, error: "先把「原剧本」填上，再来预览模型自动分集" });
        const existingState = db.getEpisodePlanningState(folder.id);
        // 完成后只读已锁定的章节 IR，不再重算原文，避免悄悄改写已锁定的分集依据。
        if (existingState?.planDone) {
            return void res.json({
                ok: true, dramaId: folder.id, done: true, groups: [], chapters: [], model: "",
                planCursor: existingState.planCursor, planDone: true, lastChapterIndex: existingState.lastChapterIndex,
                message: "全部分集已完成，不能再修改分集方式或分集结果",
            });
        }
        // 首次预览会落稳定章节 ID 与游标状态（基础设施写入，不写分集结果、不建集）。
        const chapters = sourcedChapters(db, folder, plan);
        const state = db.getEpisodePlanningState(folder.id)!;
        const window = batchWindow(state, chapters);
        if (window.done) {
            return void res.json({
                ok: true, dramaId: folder.id, done: true, groups: [], chapters: [], model: "",
                planCursor: state.planCursor, planDone: true, lastChapterIndex: state.lastChapterIndex,
                message: "全部分集已完成，不能再修改分集方式或分集结果",
            });
        }
        const episodes = db.listDramaEpisodes(folder.id);
        const startNumber = episodes.reduce((max, item) => Math.max(max, item.episodeNumber), 0) + 1;
        const previousCliffhanger = plan.modelEpisodeGroups.at(-1)?.cliffhanger || "";
        try {
            const result = await proposeEpisodeGrouping(stores, {
                name: String(folder.name || ""),
                chapters: window.chapters.map(groupingChapter),
                startNumber,
                previousCliffhanger,
                model: parsed.data.model,
                instruction: parsed.data.instruction,
            });
            // 候选只返回：不写分集快照、不建集；只有游标/章节 IR 落库，供稳定 ID 复用。
            res.json({
                ok: true, dramaId: folder.id, model: result.model, done: false,
                batch: {
                    cursor: state.planCursor, nextCursor: window.nextCursor,
                    lastChapterIndex: state.lastChapterIndex, chars: window.chars,
                    maxChapters: Math.min(state.batchChapters, PLAN_BATCH_MAX_CHAPTERS),
                    maxChars: Math.min(state.batchChars, PLAN_BATCH_MAX_CHARS),
                    remainingChapters: chapters.filter((chapter) => chapter.chapterIndex >= window.nextCursor).length,
                },
                chapters: window.chapters.map((chapter) => ({ index: chapter.chapterIndex, id: chapter.id, title: chapter.title, chars: chapter.body.length })),
                groups: result.groups,
            });
        } catch (error) {
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    router.post<Record<string, string>>(`${base}/episode-grouping-auto`, async (req, res) => {
        const parsed = episodeGroupingPreviewSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        // 客户端提前断开时只中断「当前批次」的 LLM 调用；已提交批次完整保留，可再次触发续跑。
        const controller = new AbortController();
        res.on("close", () => { if (!res.writableEnded) controller.abort(); });
        const outcome = await autoPlanAllBatches(db, events, stores, String(req.params.dramaId), {
            model: parsed.data.model, instruction: parsed.data.instruction, signal: controller.signal,
        });
        res.status(outcome.ok ? 200 : outcome.status || 400).json(outcome);
    });

    router.post<Record<string, string>>(`${base}/episode-grouping-apply`, (req, res) => {
        const parsed = episodeGroupingApplySchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        const folder = db.listCanvasFolders(String(req.params.dramaId))[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        const commit = commitGroupingBatch(db, events, folder, parsed.data.groups, parsed.data.expectedUpdatedAt);
        if (!commit.ok) return void res.status(commit.status).json({ ok: false, error: commit.error });
        res.json({
            ok: true, dramaId: folder.id, replayed: commit.replayed, episodes: commit.episodes,
            groups: commit.groups, updatedAt: commit.updatedAt, planCursor: commit.planCursor,
            planDone: commit.planDone, lastChapterIndex: commit.lastChapterIndex,
        });
    });
}

export const scriptBodySchema = z.object({
    // 自调用重试时沿同一个 ID 取回原分场结果，绝不重复跑 LLM。
    operationId: z.string().trim().min(1).optional(),
    model: z.string().trim().max(200).optional(),
    instruction: z.string().trim().max(2000).optional(),
    // 影策制作设置：钩子/悬念作为用户倾向引导分场生成，思考等级透传文本模型。
    hook: z.string().trim().max(500).optional(),
    cliffhanger: z.string().trim().max(500).optional(),
    reasoningEffort: z.string().trim().max(50).optional(),
}).strict();

/**
 * 单集剧本大纲（分场）：一场一行。分场正文回候选，钩子和悬念随分集保存。
 * 集间承接：取上一集剧本大纲的最后一场塞进提示词，避免每集各写各的。
 */
const SCRIPT_PROPOSAL_SCOPE = "script-proposal";
type ScriptProposal = Awaited<ReturnType<typeof proposeEpisodeScript>>;
type ScriptReviewDecision = z.infer<typeof reviewDecisionSchema>;
class ScriptReviewError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

function readScriptProposalReceipt(db: BackendDatabase, operationId: string) {
    const hash = db.getOperationReceiptHash(operationId, SCRIPT_PROPOSAL_SCOPE);
    const receipt = hash && db.getOperationReceipt(operationId, SCRIPT_PROPOSAL_SCOPE, hash);
    return hash && receipt ? { hash, receipt } : null;
}

function scriptProposalCandidate(receipt: Record<string, unknown>) {
    const proposal = receipt.proposal as ScriptProposal | undefined;
    if (!proposal || typeof proposal.text !== "string" || !proposal.text.trim()
        || typeof proposal.synopsis !== "string" || typeof proposal.hook !== "string" || typeof proposal.cliffhanger !== "string") {
        throw new ScriptReviewError(409, "SCRIPT_REVIEW_RECEIPT_INVALID", "原分场候选回执不完整，无法采纳。");
    }
    return { text: proposal.text, synopsis: proposal.synopsis, hook: proposal.hook, cliffhanger: proposal.cliffhanger };
}

function readLiveScriptReview(db: BackendDatabase, pipeline: PipelineStore, episodeId: string, jobId: string) {
    const episode = db.getDramaEpisode(episodeId);
    if (!episode) throw new ScriptReviewError(404, "EPISODE_NOT_FOUND", "分集不存在");
    const job = pipeline.job(jobId);
    if (!job || job.episode_id !== episode.id || job.drama_id !== episode.dramaId || job.kind !== "script" || job.stage !== "script") {
        throw new ScriptReviewError(404, "SCRIPT_REVIEW_NOT_FOUND", "分场候选与当前分集作业不匹配。");
    }
    const payload = pipeline.jobPayload(job);
    const marker = payload.scriptProposalReview as { operationId?: unknown } | undefined;
    const operationId = typeof marker?.operationId === "string" ? marker.operationId : "";
    if (job.status !== "awaiting_review" || payload.directWrite || !operationId) {
        throw new ScriptReviewError(409, "SCRIPT_REVIEW_STALE", "原改编作业已不在待确认状态，请刷新。");
    }
    if (pipeline.listJobs(episode.dramaId, ["queued", "running", "awaiting_review"]).some(other =>
        other.id !== job.id && other.episode_id === episode.id && other.kind === "script" && other.stage === "script"
        && !pipeline.jobPayload(other).directWrite)) {
        throw new ScriptReviewError(409, "SCRIPT_REVIEW_STALE", "本集已有另一个改编作业，请刷新。");
    }
    const stored = readScriptProposalReceipt(db, operationId);
    if (!stored || stored.receipt.episodeId !== episode.id || stored.receipt.pendingStoryBeats !== true
        || stored.receipt.reviewRequired !== true || stored.receipt.scriptReviewDecision) {
        throw new ScriptReviewError(409, "SCRIPT_REVIEW_RECEIPT_INVALID", "原改编候选已不再待确认，请刷新。");
    }
    const candidate = scriptProposalCandidate(stored.receipt);
    const current = { fullPlot: episode.fullPlot, synopsis: episode.synopsis };
    // Bind the decision to exactly the receipt, job incarnation and script fields the user reviewed.
    // Other independent production settings and native story-beat edits are deliberately excluded.
    const reviewToken = createHash("sha256").update(JSON.stringify([
        episode.id, episode.createdAt, job.id, job.created_at, job.updated_at, job.attempt,
        job.payload_json, operationId, stored.hash, candidate, current,
    ])).digest("hex");
    return { episode, job, operationId, reviewToken, candidate, current, stored };
}

export function registerDramaScriptRoutes(router: Router, db: BackendDatabase, stores: Pick<Stores, "settings">, base = "/drama/episodes/:episodeId", events?: BackendEventBus) {
    type Proposal = ScriptProposal;
    // Use the exact same SQLite connection for script, receipt and releasing the parked job.
    const pipeline = new PipelineStore(db.db);
    const respondReviewError = (res: import("express").Response, error: unknown) => {
        if (error instanceof ScriptReviewError) {
            res.status(error.status).json({ ok: false, code: error.code, error: error.message });
        } else {
            res.status(503).json({ ok: false, code: "SCRIPT_REVIEW_NOT_SAVED",
                error: "分场候选确认尚未保存，请重试。" });
            console.error("[script-proposal-review] decision failed", error instanceof Error ? error.message : String(error));
        }
    };
    router.get<Record<string, string>>(`${base}${SCRIPT_REVIEW_SUFFIX}`, (req, res) => {
        try {
            const { episode, job, operationId, reviewToken, candidate, current } = readLiveScriptReview(db, pipeline, String(req.params.episodeId), String(req.params.jobId));
            res.json({ ok: true, episodeId: episode.id, jobId: job.id, operationId, reviewToken, candidate, current });
        } catch (error) { respondReviewError(res, error); }
    });
    router.post<Record<string, string>>(`${base}${SCRIPT_REVIEW_SUFFIX}`, (req, res) => {
        const parsed = reviewDecisionSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "候选确认参数无效。" });
        const { operationId, reviewToken, decision } = parsed.data;
        const episodeId = String(req.params.episodeId), jobId = String(req.params.jobId);
        try {
            db.db.exec("BEGIN IMMEDIATE");
            const episode = db.getDramaEpisode(episodeId);
            if (!episode) throw new ScriptReviewError(404, "EPISODE_NOT_FOUND", "分集不存在");
            const job = pipeline.job(jobId);
            if (!job || job.episode_id !== episodeId || job.drama_id !== episode.dramaId || job.kind !== "script" || job.stage !== "script") {
                throw new ScriptReviewError(404, "SCRIPT_REVIEW_NOT_FOUND", "分场候选与当前分集作业不匹配。");
            }
            const prior = readScriptProposalReceipt(db, operationId);
            const resolved = prior?.receipt.scriptReviewDecision as (ScriptReviewDecision & { jobId: string; episodeId: string; episodeCreatedAt: string }) | undefined;
            if (resolved && resolved.episodeId === episodeId && resolved.episodeCreatedAt === episode.createdAt
                && resolved.jobId === jobId && prior?.receipt.episodeId === episodeId) {
                if (resolved.decision !== decision || resolved.reviewToken !== reviewToken) {
                    throw new ScriptReviewError(409, "SCRIPT_REVIEW_RESOLVED", "该候选已确认，不能改为另一种决定。");
                }
                db.db.exec("COMMIT");
                res.json({ ok: true, episodeId, jobId, operationId, decision, replayed: true });
                return;
            }
            const review = readLiveScriptReview(db, pipeline, episodeId, jobId);
            if (review.operationId !== operationId || review.reviewToken !== reviewToken) {
                throw new ScriptReviewError(409, "SCRIPT_REVIEW_STALE", "分场候选或现有剧本已变化，请刷新并重新确认。");
            }
            let updated = episode;
            if (decision === "apply") {
                const text = review.candidate.text.trim();
                // This operation intentionally saves only the two existing episode script columns.
                // It never calls the model, production.edit, re-split, publish, or generation routes.
                const changed = db.db.prepare(`UPDATE drama_episodes SET full_plot=?, synopsis=?, updated_at=?
                    WHERE id=? AND drama_id=? AND created_at=? AND COALESCE(full_plot,'')=? AND COALESCE(synopsis,'')=?`)
                    .run(text, review.candidate.synopsis.trim() || text, new Date().toISOString(),
                        episodeId, episode.dramaId, episode.createdAt, review.current.fullPlot, review.current.synopsis);
                if (changed.changes !== 1) throw new ScriptReviewError(409, "SCRIPT_REVIEW_STALE", "本集剧本已变化，请刷新。");
                updated = db.getDramaEpisode(episodeId)!;
            }
            db.putOperationReceipt(operationId, SCRIPT_PROPOSAL_SCOPE, review.stored.hash, {
                ...review.stored.receipt, pendingStoryBeats: false,
                scriptReviewDecision: { episodeId, episodeCreatedAt: episode.createdAt, jobId, operationId, reviewToken, decision },
            });
            if (!pipeline.finishScriptProposalReview(review.job, operationId, decision)) {
                throw new ScriptReviewError(409, "SCRIPT_REVIEW_STALE", "原改编作业已变化，请刷新。");
            }
            db.db.exec("COMMIT");
            if (decision === "apply") events?.publish({ type: "drama-episode.updated", entityId: episodeId, payload: updated });
            res.json({ ok: true, episodeId, jobId, operationId, decision, episode: updated });
        } catch (error) {
            if (db.db.isTransaction) db.db.exec("ROLLBACK");
            respondReviewError(res, error);
        }
    });
    // Concurrent requests for one operation share the same model call and the same pre-call baseline.
    const generating = new Map<string, { requestHash: string; baseline: string; result: Promise<Proposal> }>();
    router.post<Record<string, string>>(`${base}/script-proposal`, async (req, res) => {
        const parsed = scriptBodySchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        const episode = db.getDramaEpisode(String(req.params.episodeId));
        if (!episode) return void res.status(404).json({ ok: false, error: "分集不存在" });
        // 幂等回执：写请求送达但连接中断时，调用方沿同一 operationId 取回原结果，不重复跑 LLM。
        const operationId = parsed.data.operationId || randomUUID();
        const receiptScope = SCRIPT_PROPOSAL_SCOPE;
        const requestHash = createHash("sha256").update(JSON.stringify([episode.id, { ...parsed.data, operationId: undefined }])).digest("hex");
        const service = new EpisodeProductionService(db);
        const beatBaseline = (draft: ReturnType<typeof service.getForRead>["draft"]) =>
            JSON.stringify([Boolean(draft.storyBeats), draft.storyBeats
                ? { hook: draft.storyBeats.hook, cliffhanger: draft.storyBeats.cliffhanger } : readEpisodeStoryBeats(draft)]);
        const resolvedResponse = () => res.status(409).json({ ok: false, operationId, episodeId: episode.id,
            code: "SCRIPT_REVIEW_RESOLVED", error: "该分场候选已人工决定，请开始新的改编作业。" });
        const conflictResponse = (result: Proposal) => res.status(409).json({
            ok: false, operationId, episodeId: episode.id, ...result, storyBeatsSaved: false, code: "STORY_BEATS_CHANGED",
            error: "STORY_BEATS_CHANGED: 本集钩子或悬念已被重新编辑，保留现值；本次候选仍可查看。",
        });
        const finishProposal = async (result: Proposal, baseline: string, replayed = false) => {
            try {
                if (result.hook || result.cliffhanger) {
                    // The successful proposal receipt and native beats commit together. Historical receipts
                    // are final: replay must never overwrite a newer manual edit or issue another model call.
                    await service.edit(episode.id, {
                        operationId: createHash("sha256").update(JSON.stringify([receiptScope, episode.id, operationId])).digest("hex"),
                        ops: [{ type: "set_episode_story_beats", hook: result.hook, cliffhanger: result.cliffhanger }],
                    }, undefined, false, (_next, previous) => {
                        // A conflict that was already shown to a user is a frozen candidate.
                        // Even if beats later return to their old value, no automatic retry may save them.
                        const receipt = db.getOperationReceipt(operationId, receiptScope, requestHash);
                        if (receipt?.scriptReviewDecision) throw new Error("SCRIPT_REVIEW_RESOLVED");
                        if (receipt?.reviewRequired || baseline !== beatBaseline(previous.draft)) throw new Error("STORY_BEATS_CHANGED");
                        db.putOperationReceipt(operationId, receiptScope, requestHash, result);
                    });
                } else {
                    db.putOperationReceipt(operationId, receiptScope, requestHash, result);
                }
                res.json({ ok: true, operationId, episodeId: episode.id, ...result, ...(replayed ? { replayed: true } : {}) });
            } catch (error) {
                // A generated candidate is still readable. A retry of this operation finishes the write
                // from its pending receipt rather than silently reporting success or paying twice.
                if (error instanceof Error && error.message === "SCRIPT_REVIEW_RESOLVED") {
                    resolvedResponse(); return;
                }
                if (error instanceof Error && error.message === "STORY_BEATS_CHANGED") {
                    // Record the conflict itself, not just the pending candidate. The pipeline will
                    // park its job based on this exact response; a later retry must not resurrect it.
                    try {
                        db.db.exec("BEGIN IMMEDIATE");
                        const receipt = db.getOperationReceipt(operationId, receiptScope, requestHash);
                        if (receipt?.scriptReviewDecision) {
                            db.db.exec("COMMIT"); resolvedResponse(); return;
                        }
                        if (!receipt || receipt.pendingStoryBeats !== true) throw new Error("原分场候选待确认回执已失效");
                        db.putOperationReceipt(operationId, receiptScope, requestHash, { ...receipt, episodeId: episode.id, reviewRequired: true });
                        db.db.exec("COMMIT");
                        conflictResponse(result);
                    } catch (writeError) {
                        if (db.db.isTransaction) db.db.exec("ROLLBACK");
                        res.status(503).json({ ok: false, operationId, episodeId: episode.id, ...result, storyBeatsSaved: false,
                            error: `SCRIPT_BEATS_NOT_SAVED: 无法保存冲突待确认回执，请重试同一操作。原因：${writeError instanceof Error ? writeError.message : String(writeError)}` });
                    }
                    return;
                }
                res.status(503).json({ ok: false, operationId, episodeId: episode.id, ...result, storyBeatsSaved: false,
                    error: `SCRIPT_BEATS_NOT_SAVED: 分场候选已保留，但钩子和悬念尚未保存；请重试同一操作。原因：${error instanceof Error ? error.message : String(error)}` });
            }
        };
        const readPrior = () => {
            const existingHash = db.getOperationReceiptHash(operationId, receiptScope) ?? generating.get(operationId)?.requestHash;
            if (existingHash !== undefined && existingHash !== requestHash) {
                res.status(409).json({ ok: false, error: "SCRIPT_PROPOSAL_ID_REUSED: 同一 operationId 不能复用不同的改编请求" });
                return true;
            }
            const prior = db.getOperationReceipt(operationId, receiptScope, requestHash);
            if (!prior) return false;
            if (prior.scriptReviewDecision) { resolvedResponse(); return true; }
            if (prior.pendingStoryBeats === true && prior.reviewRequired === true) {
                conflictResponse(prior.proposal as Proposal); return true;
            }
            if (prior.pendingStoryBeats === true) return finishProposal(prior.proposal as Proposal, prior.baseline as string, true);
            res.json({ ok: true, operationId, episodeId: episode.id, ...prior, replayed: true });
            return true;
        };
        const prior = readPrior();
        if (prior) { await prior; return; }
        const folder = db.listCanvasFolders(episode.dramaId)[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        const plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
        const previous = db.listDramaEpisodes(episode.dramaId)
            .filter((item) => item.episodeNumber < episode.episodeNumber && String(item.fullPlot || "").trim())
            .sort((left, right) => right.episodeNumber - left.episodeNumber)[0];
        const previousTail = previous ? String(previous.fullPlot).trim().split(String.fromCharCode(10)).filter(Boolean).slice(-1)[0] : "";
        // 改编真值只取本集覆盖章节的正文（影策 loadChapters(e.ChapterIDsJSON)），
        // 不回退整份 sourceScript：那会让每集拿到同一份全书，改编出跨集重复的剧情与镜头。
        // 手工加集未绑定章节时用本集导入的原文合成一章；既无绑定也无原文才留空，不复制其它集的内容。
        let episodeSource = "";
        try {
            const chapterTexts = db.listEpisodeSourceChapters(episode.id)
                .map((chapter) => String(chapter?.body || "").trim())
                .filter(Boolean);
            if (chapterTexts.length) episodeSource = chapterTexts.join("\n\n");
        } catch { /* 取不到章节就不注入原文 */ }
        // 入口单章字数护栏：本集原文合并超 12000 字直接拒绝（不截断，避免台词被吞），与章节写入入口同一阈值。
        try {
            assertEpisodeSourceWithinLimit(episodeSource, `第 ${episode.episodeNumber} 集原文`);
        } catch (limitError) {
            return void res.status(400).json({ ok: false, error: limitError instanceof Error ? limitError.message : String(limitError) });
        }
        const generate = async () => {
            // 影策制作设置真生效：把用户指定的钩子/悬念倾向合进 instruction（作为补充要求引导分场），
            // 思考等级随请求透传给 proposeEpisodeScript（不再写死 auto）。
            const instructionBits = [parsed.data.instruction];
            if (parsed.data.hook?.trim()) instructionBits.push(`开场钩子倾向：${parsed.data.hook.trim()}`);
            if (parsed.data.cliffhanger?.trim()) instructionBits.push(`结尾悬念倾向：${parsed.data.cliffhanger.trim()}`);
            // 剧本类长期规则进手动「重新改编本集」；自动流水线也读同一份规则（pipeline.ts）。
            const scriptRules = await learnedRulesCompact(["script"], 1200);
            if (scriptRules) instructionBits.unshift(scriptRules);
            const instruction = instructionBits.filter(Boolean).join("\n").slice(0, 2000);
            return proposeEpisodeScript(stores, {
                episodeNumber: episode.episodeNumber,
                title: String(episode.title || ""),
                synopsis: String(episode.synopsis || ""),
                outline: String(folder.outline || ""),
                worldContext: plan.outlineDetail.worldContext,
                threeActs: plan.outlineDetail.threeActs,
                ending: plan.outlineDetail.ending,
                source: episodeSource,
                previousTail,
                model: parsed.data.model,
                instruction,
                reasoningEffort: parsed.data.reasoningEffort,
                onProvider: model => pipeline.recordScriptProposalProvider(episode.dramaId, episode.id, operationId, model),
            });
        };
        let flight = generating.get(operationId);
        try {
            if (!flight) {
                // Capture only the fields this proposal may update, before the first asynchronous step.
                const baseline = beatBaseline(service.getForRead(episode.id).draft);
                flight = { requestHash, baseline, result: generate() };
                generating.set(operationId, flight);
            }
            const result = await flight.result;
            // Atomically reserve the candidate. The in-memory flight only covers
            // this process; a late model response must not overwrite a receipt
            // finalized (or manually reviewed) through another SQLite connection.
            let inserted = false;
            try {
                db.db.exec("BEGIN IMMEDIATE");
                const owner = db.db.prepare("SELECT scope, request_hash FROM drama_operation_receipts WHERE operation_id=?").get(operationId);
                if (owner && (owner.scope !== receiptScope || owner.request_hash !== requestHash)) {
                    db.db.exec("COMMIT");
                    return void res.status(409).json({ ok: false, error: "SCRIPT_PROPOSAL_ID_REUSED: 同一 operationId 不能复用不同的改编请求" });
                }
                if (!owner) {
                    db.putOperationReceipt(operationId, receiptScope, requestHash, result.hook || result.cliffhanger ? {
                        episodeId: episode.id, pendingStoryBeats: true, proposal: result, baseline: flight.baseline,
                    } : result);
                    inserted = true;
                }
                db.db.exec("COMMIT");
            } catch (error) {
                if (db.db.isTransaction) db.db.exec("ROLLBACK");
                return void res.status(503).json({ ok: false, operationId, episodeId: episode.id, ...result, storyBeatsSaved: false,
                    error: `SCRIPT_PROPOSAL_NOT_RECORDED: 分场已生成但未能存入回执，重试可能重新调用模型。原因：${error instanceof Error ? error.message : String(error)}` });
            }
            if (!inserted) {
                const concurrent = readPrior();
                if (concurrent) { await concurrent; return; }
                return void res.status(503).json({ ok: false, operationId, episodeId: episode.id,
                    error: "SCRIPT_PROPOSAL_NOT_RECORDED: 原分场候选回执不可读取，请重试同一操作。" });
            }
            if (!result.hook && !result.cliffhanger) return void res.json({ ok: true, operationId, episodeId: episode.id, ...result });
            await finishProposal(result, flight.baseline);
        } catch (error) {
            console.error(`[script-proposal] 生成失败 episode=${episode.id} detail=`, error instanceof Error ? error.stack || error.message : error);
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        } finally {
            if (generating.get(operationId) === flight) generating.delete(operationId);
        }
    });
}


const planningPatchSchema = z.object({
    directingRules: directingRulesSchema.nullable().optional(),
    sourceScript: z.string().max(400000).optional(),
    sourceFormat: z.enum(["novel", "script", "storyboard"]).optional(),
    outline: z.string().max(400000).optional(),
    topic: dramaTopicSchema.partial().optional(),
    outlineDetail: dramaOutlineDetailSchema.partial().optional(),
    bible: dramaBibleSchema.partial().optional(),
    outlineModel: z.string().trim().max(200).optional(),
    episodeMode: z.enum(["auto", "chapter"]).optional(),
    modelEpisodeGroups: z.array(modelEpisodeGroupSchema).optional(),
    expectedUpdatedAt: z.string().trim().min(1).optional(),
}).strict();

function planningSteps(folder: { outline?: string | null }, plan: z.infer<typeof dramaProductionPlanSchema>, episodes: Array<{ fullPlot?: string | null; synopsis?: string | null; episodeNumber: number }>) {
    const pending = episodes.filter((episode) => !episodeHasScript(episode)).map((episode) => episode.episodeNumber).sort((left, right) => left - right);
    return {
        topic: Boolean(plan.topic.theme || plan.topic.themes.length || plan.topic.logline.trim()),
        outline: Boolean(String(folder.outline || "").trim()) && Boolean(plan.outlineDetail.worldContext.trim()),
        script: { total: episodes.length, written: episodes.length - pending.length, pending },
    };
}

/**
 * 剧目级策划的读写口：网页的「原剧本 / 选题 / 大纲 / 剧本」与 agent 走同一条真值
 * （folder.outline = 故事线，folder.productionPlan = 原剧本+选题+大纲补充段）。
 * 只做读写，不生成；生成仍走 outline-proposal / script-proposal。
 */
export function registerDramaPlanningStateRoutes(router: Router, db: BackendDatabase, base = "/drama/:dramaId/planning") {
    router.get<Record<string, string>>(base, (req, res) => {
        const folder = db.listCanvasFolders(String(req.params.dramaId))[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        const plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
        const episodes = db.listDramaEpisodes(String(req.params.dramaId));
        const planning = db.getEpisodePlanningState(folder.id);
        const includeSource = String(req.query.include || "").includes("sourceScript");
        res.json({
            ok: true,
            dramaId: folder.id,
            name: String(folder.name || ""),
            updatedAt: String(folder.updatedAt || ""),
            steps: planningSteps(folder, plan, episodes),
            outline: String(folder.outline || ""),
            topic: plan.topic,
            outlineDetail: plan.outlineDetail,
            outlineModel: plan.outlineModel,
            directingRules: plan.directingRules ?? null,
            episodeMode: plan.episodeMode || "chapter",
            modelEpisodeGroups: plan.modelEpisodeGroups,
            planCursor: planning?.planCursor ?? 0,
            planDone: planning?.planDone ?? false,
            lastChapterIndex: planning?.lastChapterIndex ?? 0,
            sourceScriptBytes: Buffer.byteLength(plan.sourceScript, "utf8"),
            ...(includeSource ? { sourceScript: plan.sourceScript } : { sourceScriptHint: "原剧本正文较大，需要时加 ?include=sourceScript 读取" }),
        });
    });

    router.patch<Record<string, string>>(base, (req, res) => {
        const parsed = planningPatchSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") });
        const folder = db.listCanvasFolders(String(req.params.dramaId))[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        const current = dramaProductionPlanSchema.parse(folder.productionPlan || {});
        const patch = parsed.data;
        if (patch.directingRules !== undefined && !patch.expectedUpdatedAt) {
            return void res.status(400).json({ ok: false, error: "DIRECTING_RULES_REVISION_REQUIRED: save with current expectedUpdatedAt" });
        }
        const planning = db.getEpisodePlanningState(folder.id);
        // sourceScript 停写留档：原文真值只在 source_chapters。若章节表尚为空（老剧目/首次导入尚未切章），
        // 本次 PATCH 作为一次性导入网关：落进章节表后清掉副本；已有章节时拒绝改副本（改走按章编辑）。
        if (patch.sourceScript !== undefined) {
            if (planning?.planDone) {
                return void res.status(409).json({ ok: false, error: "分集已完成，不能修改分集方式或分集结果" });
            }
            if ((planning?.planCursor ?? 0) > 0) {
                return void res.status(409).json({ ok: false, error: "分集已开始规划，不能修改原剧本（否则稳定章节 ID 会漂移）；请用按章编辑改原文" });
            }
            if (db.listSourceChapters(folder.id).length) {
                return void res.status(409).json({ ok: false, error: "原文已存入章节表（source_chapters），请用按章编辑修改；sourceScript 旧副本只读留档" });
            }
            try {
                const saved = db.upsertCanvasFolder({
                    ...folder,
                    productionPlan: dramaProductionPlanSchema.parse({ ...current, sourceScript: "" }),
                    updatedAt: new Date().toISOString(),
                    expectedPlanningUpdatedAt: patch.expectedUpdatedAt || folder.updatedAt,
                });
                db.syncSourceChapters(folder.id, patch.sourceScript, {
                    excluded: current.sourceSplit?.excluded || [],
                    maxChars: Number(current.sourceSplit?.maxChars) || NOVEL_MAX_CHARS,
                }, current.episodeMode || "chapter", patch.sourceFormat);
                const episodes = db.listDramaEpisodes(String(req.params.dramaId));
                return void res.json({
                    ok: true, dramaId: saved.id, updatedAt: String(saved.updatedAt || ""), applied: ["sourceScript"],
                    source: "source_chapters", chapters: db.listSourceChapters(folder.id).length,
                    steps: planningSteps(saved, dramaProductionPlanSchema.parse(saved.productionPlan || {}), episodes),
                });
            } catch (error) {
                return void res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
            }
        }
        if (planning?.planDone && (patch.episodeMode !== undefined || patch.modelEpisodeGroups !== undefined || patch.sourceScript !== undefined)) {
            return void res.status(409).json({ ok: false, error: "分集已完成，不能修改分集方式或分集结果" });
        }
        if ((planning?.planCursor ?? 0) > 0 && patch.sourceScript !== undefined) {
            return void res.status(409).json({ ok: false, error: "分集已开始规划，不能修改原剧本（否则稳定章节 ID 会漂移）" });
        }
        const plan = dramaProductionPlanSchema.parse({
            ...current,
            ...(patch.outlineModel === undefined ? {} : { outlineModel: patch.outlineModel }),
            ...(patch.directingRules === undefined ? {} : { directingRules: patch.directingRules ?? undefined }),
            ...(patch.sourceScript === undefined ? {} : { sourceScript: patch.sourceScript }),
            ...(patch.episodeMode === undefined ? {} : { episodeMode: patch.episodeMode }),
            ...(patch.modelEpisodeGroups === undefined ? {} : { modelEpisodeGroups: patch.modelEpisodeGroups }),
            topic: { ...current.topic, ...(patch.topic || {}) },
            outlineDetail: { ...current.outlineDetail, ...(patch.outlineDetail || {}) },
        });
        try {
            const saved = db.upsertCanvasFolder({
                ...folder,
                ...(patch.outline === undefined ? {} : { outline: patch.outline }),
                productionPlan: plan,
                updatedAt: new Date().toISOString(),
                expectedPlanningUpdatedAt: patch.expectedUpdatedAt || folder.updatedAt,
            });
            if (patch.episodeMode !== undefined) db.setEpisodePlanningMode(folder.id, patch.episodeMode);
            const episodes = db.listDramaEpisodes(String(req.params.dramaId));
            res.json({
                ok: true,
                dramaId: saved.id,
                updatedAt: String(saved.updatedAt || ""),
                applied: Object.keys(patch).filter((key) => key !== "expectedUpdatedAt"),
                steps: planningSteps(saved, plan, episodes),
            });
        } catch (error) {
            res.status(409).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });
}


/**
 * 剧目阶段：选题 → 大纲 → 剧本 → 资产 → 分镜 → 视频。
 * 只派生，不存第二份状态：预约前四段看剧目字段，后三段看每集已保存的业务证据。
 * 网页步骤条、agent 的 drama_stage_status、每轮注入的阶段块都用这一份。
 */
function stagePayload(db: BackendDatabase, planner: H3RunPlanner, folder: { id: string; name?: string | null; outline?: string | null; productionPlan?: unknown }) {
    const plan = dramaProductionPlanSchema.parse(folder.productionPlan || {});
    const episodes = db.listDramaEpisodes(folder.id);
    const episodeIds = episodes.map((episode) => episode.id);
    const stages = db.listEpisodeProductionStages(episodeIds);
    const signals = db.listEpisodeProductionSignals(episodeIds, canvasId => {
        const project = db.getCanvasProject(canvasId);
        return project ? planner.selectedOutputStates(project) : [];
    });
    const input = {
        topic: plan.topic,
        outline: String(folder.outline || ""),
        outlineDetail: plan.outlineDetail,
        episodes: episodes.map((episode) => {
            const cursor = stages[episode.id] || null;
            const derived = deriveEpisodeProductionStage(signals[episode.id]);
            // 游标只表示工作位置；完成统计使用已保存的分集证据。
            const stage = cursor?.current ? cursor : derived;
            return {
                episodeNumber: episode.episodeNumber,
                episodeId: episode.id,
                fullPlot: episode.fullPlot,
                synopsis: episode.synopsis,
                stage,
                signals: signals[episode.id],
                stageSource: cursor?.current ? "cursor" as const : derived ? "derived" as const : null,
            };
        }) as DramaStageEpisode[],
    };
    const states = dramaStageStates(input);
    const next = dramaNextAction(states);
    return {
        ok: true,
        dramaId: folder.id,
        name: String(folder.name || ""),
        states,
        next,
        context: renderDramaStageContext({ dramaName: String(folder.name || ""), dramaId: folder.id, states }),
        activity: freshestStageActivity([folder.id, ...episodes.flatMap((episode) => [episode.id, String(episode.canvasId || "")])]),
        episodes: input.episodes.map((episode) => ({
            episodeId: episode.episodeId || "",
            episodeNumber: episode.episodeNumber,
            stage: episode.stage?.current || null,
            done: episode.stage?.done || [],
            progress: {
                prompts: { done: episode.signals?.promptClips || 0, total: episode.signals?.segments || 0 },
                video: {
                    done: episode.signals?.videoClips || 0, total: episode.signals?.segments || 0,
                    withArchive: episode.signals?.archivedVideoClips || 0, needsReview: episode.signals?.reviewVideoClips || 0,
                },
                keyframes: { count: episode.signals?.keyframes || 0, skipped: episode.signals?.keyframesSkipped === true },
            },
            stageSource: episode.stageSource || null,
        })),
    };
}

export function registerDramaStageRoutes(router: Router, db: BackendDatabase, stores: Stores) {
    const planner = new H3RunPlanner(stores);
    router.get<Record<string, string>>("/drama/:dramaId/stage", (req, res) => {
        const folder = db.listCanvasFolders(String(req.params.dramaId))[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        res.json(stagePayload(db, planner, folder));
    });
    router.get<Record<string, string>>("/drama/by-canvas/:canvasId/stage", (req, res) => {
        const episode = db.getDramaEpisodeByCanvasId(String(req.params.canvasId));
        if (!episode) return void res.status(404).json({ ok: false, error: "这个画布没有绑定分集" });
        const folder = db.listCanvasFolders(episode.dramaId)[0];
        if (!folder) return void res.status(404).json({ ok: false, error: "剧目不存在" });
        res.json(stagePayload(db, planner, folder));
    });
}
