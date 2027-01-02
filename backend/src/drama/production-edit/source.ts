import { ledgerRowKey } from "./continuity-merge.js";
import { rows as clipRows } from "../clip-storyboard.js";
import crypto from "node:crypto";
import { currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";

import { directorModules, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { bundledSourceValidatorIdentity } from "@basketikun/canvas-agent/skills/production-runtime";

import { directorHash, projectDirector } from "../director.js";
import { importDemandScriptBlocks } from "../script-demand-import.js";
import { type EditContext, type Op, record, patchDirectorSource, refreshSource } from "./contract.js";

export function initializeDirector(data: EpisodeProductionData, brief: string, initialScriptScenes?: Record<string, unknown>[], mediaProductionMode?: "prompt_only" | "per_item" | "automatic") {
    const sourceValidator = bundledSourceValidatorIdentity();
    const source = { version: 2, prompt_assembly: { version: 2 }, background_music_enabled: data.settings.backgroundMusicEnabled === true, brief, fps_num: 24, fps_den: 1,
        script_scenes: initialScriptScenes || [], shots: [], utterances: [], subject_registry: [],
        character_registry: [], scene_registry: (() => {
            // 内部 script ID 只负责归组；只有正文里的地点才进入场景登记。
            const first = initialScriptScenes?.[0] as Record<string, unknown> | undefined;
            if (!first) return [];
            const sceneKey = String(first.scene_name || first.location || "").trim();
            if (!sceneKey) return [];
            return [{ id: sceneKey, name: String(first.scene_name || sceneKey), location: String(first.location || ""), time_of_day: String(first.time_of_day || "") }];
        })(), asset_plan: [], asset_cards: [], segments: [],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] } };
    data.director = {
        schemaVersion: 1,
        sourceValidator,
        source,
        sourceHash: directorHash(source),
        modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned" as const, evidence: [], unresolved: [] }])),
        artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [],
        workflow: { contentDeliveryMode: "auto_file_batch", mediaProductionMode: mediaProductionMode || "per_item" },
    };
}

export function initializeFromDemand(
    draft: EpisodeProductionData,
    ctx: Pick<EditContext, "db" | "owner" | "planMediaProductionMode">,
) {
    const episode = ctx.db.getDramaEpisode(ctx.owner.id);
    if (!episode) throw new Error(`分集不存在：${ctx.owner.id}`);
    const demand = [episode.synopsis, episode.fullPlot, episode.sourceText]
        .map(value => String(value || "").trim()).find(Boolean);
    if (!demand) throw new Error("CURRENT_DEMAND_EMPTY: 当前分集没有已保存的需求正文");
    // 剧集标题是叙事标签，不能因为看起来像地点就把它变成正式场景。
    // 只认正文明确标注的地点；其余文本仍作为可编辑脚本块保留。
    const location = demand.match(/^[ \t]*(?:【\s*场景\s*】|场景[：:])[ \t]*([^\r\n]+)/m)?.[1]?.trim() || "";
    const timeOfDay = demand.match(/(?:【)?时间(?:】|[：:])\s*([^\r\n]+)/)?.[1]?.trim() || "";
    const scriptId = `script-${crypto.createHash("sha256").update(episode.id).digest("hex").slice(0, 12)}`;
    const scriptScenes = importDemandScriptBlocks(demand, { blockId: scriptId, sceneId: location || scriptId, sceneName: location, location, timeOfDay });
    if (draft.director) {
        const director = draft.director;
        const source = director.source as Record<string, any>;
        const emptyCollections = ["script_scenes", "shots", "segments", "subject_registry", "character_registry", "scene_registry", "asset_plan", "asset_cards", "utterances"]
            .every(key => source[key] === undefined || Array.isArray(source[key]) && source[key].length === 0);
        const ledger = record(source.ledger);
        const emptyLedger = ["facts", "initial", "events", "requirements", "coverage"]
            .every(key => ledger[key] === undefined || Array.isArray(ledger[key]) && ledger[key].length === 0);
        const workflow = record(director.workflow);
        const currentWork = record(workflow.currentWork);
        const hasWorkflowActivity = Object.keys(currentWork).length > 0 || Boolean(workflow.agentThreadId)
            || Object.keys(record(workflow.sceneWorks)).length > 0
            || (Array.isArray(workflow.pendingDecisions) && workflow.pendingDecisions.some((item: unknown) => record(item).status === "pending"))
            || Object.keys(record(workflow.sharedReviewWorks)).length > 0
            || (Array.isArray(workflow.sharedAssetReviews) && workflow.sharedAssetReviews.length > 0)
            || Boolean(workflow.sharedReview)
            || Boolean(workflow.sharedReviewContinuation);
        const emptyShell = emptyCollections && emptyLedger && director.artifacts.length === 0 && Object.keys(director.assets).length === 0
            && Object.keys(director.shotInputs).length === 0 && director.executionAuthorized !== true && !hasWorkflowActivity;
        if (!emptyShell) throw new Error("DIRECTOR_ALREADY_INITIALIZED: 当前正式稿已有内容或工作状态；拒绝覆盖");
        source.script_scenes = scriptScenes;
        // 没有正文标记就留空；后续拆镜登记真实场景。
        if (location) source.scene_registry = [{ id: location, name: location, location, time_of_day: timeOfDay }];
        director.sourceHash = directorHash(source);
        director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
        director.executionAuthorized = false;
    } else {
        initializeDirector(draft,
            `《${episode.title}》首版制作稿；以当前分集已保存需求为唯一正文来源。`,
            scriptScenes,
            ctx.planMediaProductionMode());
    }
    projectDirector(draft);
}

export type StoryBeatsOperation = Op<"set_episode_story_beats" | "set_director_story_beats">;
export function isStoryBeatsOperation(op: { type: string }): op is StoryBeatsOperation {
    return op.type === "set_episode_story_beats" || op.type === "set_director_story_beats";
}

export function setStoryBeats(draft: EpisodeProductionData, { hook, cliffhanger }: StoryBeatsOperation) {
    draft.storyBeats = { hook, cliffhanger };
}

export function setBrief(
    draft: EpisodeProductionData,
    op: Op<"set_director_brief">,
    ctx: Pick<EditContext, "planMediaProductionMode">,
) {
    if (draft.director) patchDirectorSource(draft.director, "brief", undefined, { value: op.brief });
    else initializeDirector(draft, op.brief, undefined, ctx.planMediaProductionMode());
    projectDirector(draft);
}

export function replaceProduction(
    draft: EpisodeProductionData,
    op: Op<"set_director_production">,
    ctx: Pick<EditContext, "sceneRuntime" | "overwriteCompiledPromptTargets">,
) {
    const { overwriteCompiledPromptTargets } = ctx;
    if (Object.hasOwn(op.director.source, "_canvas_compilation_scope")) throw new Error("编译隔离标记不得写入正式源稿");
    const incoming = structuredClone(op.director);
    delete incoming.workflow.finalCutpointReviews;
    const trustedManualIds = new Set(clipRows(draft.director?.source.asset_plan).filter(plan => plan.created_by === "manual").map(plan => String(plan.id || plan.asset_id || "")));
    incoming.source.asset_plan = clipRows(incoming.source.asset_plan).map(plan => {
        const normalized = { ...plan };
        if (!trustedManualIds.has(String(normalized.id || normalized.asset_id || ""))) delete normalized.created_by;
        return normalized;
    });
    // The source flag is a compiler projection of the saved production setting.
    if (draft.settings.backgroundMusicEnabled === true || Object.hasOwn(incoming.source, "background_music_enabled")) incoming.source.background_music_enabled = draft.settings.backgroundMusicEnabled === true;
    incoming.sourceHash = directorHash(incoming.source);
    const existing = draft.director;
    // Keep the saved compiler provenance on ordinary whole-source replacements.
    if (existing && !overwriteCompiledPromptTargets?.size) {
        if (existing.engine && !incoming.engine) incoming.engine = structuredClone(existing.engine);
        if (!existing.engine) {
            if (incoming.artifacts.length) throw new Error("LEGACY_COMPILER_RECEIPT_REQUIRES_ENGINE");
            delete incoming.engine;
            incoming.sourceValidator = bundledSourceValidatorIdentity();
        } else incoming.sourceValidator = existing.sourceValidator;
    } else if (!incoming.engine) {
        incoming.sourceValidator = bundledSourceValidatorIdentity();
    }
    if (existing) {
        const workflow = existing.workflow;
        const hasWorkflowRuntimeState = Boolean(workflow.currentWork || workflow.agentThreadId || workflow.sharedReview || workflow.sharedReviewContinuation || workflow.finalCutpointReviews?.length)
            || Object.keys(workflow.sceneWorks || {}).length > 0 || Object.keys(workflow.sharedReviewWorks || {}).length > 0
            || (workflow.pendingDecisions || []).some(item => item.status === "pending");
        const hasRuntimeState = existing.artifacts.length > 0 || Object.keys(existing.assets).length > 0
            || Object.keys(existing.shotInputs).length > 0 || existing.executionAuthorized
            || hasWorkflowRuntimeState
            || Object.values(existing.modules).some(module => module.status !== "planned");
        if (!hasRuntimeState) {
            // The first saved source has no Backend runtime state to preserve.
            // Keep the supplied initial package intact, but do not carry an
            // execution authorization into the newly established source.
            incoming.executionAuthorized = false;
            draft.director = incoming;
            projectDirector(draft);
            return;
        }
        // Whole-source replacement is atomic at director.source. Backend-owned runtime
        // state stays attached to the production record; source-derived compilation
        // artifacts are retained as history but cannot remain active for the new source.
        const preserved = structuredClone(existing);
        if (ctx.sceneRuntime) for (const [workId, incomingWork] of Object.entries(incoming.workflow.sceneWorks || {})) {
            const currentWork = preserved.workflow.sceneWorks?.[workId];
            if (currentWork && incomingWork.workAdoptions) currentWork.workAdoptions = structuredClone(incomingWork.workAdoptions);
        }
        preserved.source = incoming.source;
        preserved.sourceHash = incoming.sourceHash;
        const nextSource = { ...existing, source: incoming.source, sourceHash: incoming.sourceHash };
        preserved.artifacts = preserved.artifacts.map(artifact => overwriteCompiledPromptTargets?.size && currentCompilationArtifact(nextSource, artifact)
            ? artifact
            : artifact.status === "ready" ? { ...artifact, status: "stale" as const } : artifact);
        preserved.executionAuthorized = false;
        if (overwriteCompiledPromptTargets?.size) {
            const compiled = incoming.artifacts.filter(artifact => overwriteCompiledPromptTargets.has(artifact.targetId));
            const targets = new Set(compiled.map(artifact => artifact.targetId));
            preserved.artifacts = [...preserved.artifacts.filter(artifact => !targets.has(artifact.targetId)), ...compiled];
            // Compilation resolves Subject pictures from the currently bound
            // entity nodes. Persist those exact media bindings with the artifacts;
            // otherwise the prompt is compiled from the latest image while the
            // saved director keeps the previous asset hash and immediately marks
            // every scoped artifact stale after apply.
            preserved.assets = structuredClone(incoming.assets);
            preserved.engine = incoming.engine;
        }
        if (preserved.workflow.currentWork) preserved.workflow.currentWork = { ...preserved.workflow.currentWork, sourceHash: incoming.sourceHash };
        draft.director = preserved;
    } else {
        if (incoming.workflow.currentWork) incoming.workflow.currentWork = { ...incoming.workflow.currentWork, sourceHash: incoming.sourceHash };
        incoming.executionAuthorized = false;
        draft.director = incoming;
    }
    projectDirector(draft);
}

export function editContinuity(draft: EpisodeProductionData, op: Op<"edit_director_continuity">) {
    if (!draft.director || draft.director.source.version !== 2 || (draft.director.source.ledger as any)?.contract_version !== 2) throw new Error("UNSUPPORTED_PRODUCTION_FORMAT: 当前连续性编辑只支持 Acheng Director 制作稿 v2。");
    const ledger = draft.director.source.ledger as Record<string, any>;
    for (const change of op.changes) {
        const collection = ledger[change.collection];
        if (!Array.isArray(collection)) throw new Error(`连续性集合 ${change.collection} 不存在`);
        const index = collection.findIndex((entry: any) => ledgerRowKey(entry) === change.id);
        if (change.action === "delete") {
            if (index < 0) throw new Error(`连续性条目 ${change.id} 不存在`);
            const removed = collection[index];
            collection.splice(index, 1);
            if (change.collection === "facts") {
                const factId = String(removed.id || "");
                for (const shot of clipRows(draft.director.source.shots)) {
                    if (Array.isArray(shot.continuity_facts)) shot.continuity_facts = shot.continuity_facts.filter((id: unknown) => id !== factId);
                    if (Array.isArray(shot.subject_usages)) shot.subject_usages = shot.subject_usages.map((usage: Record<string, any>) => ({
                        ...usage,
                        ...(Array.isArray(usage.continuityFactIds) ? { continuityFactIds: usage.continuityFactIds.filter((id: unknown) => id !== factId) } : {}),
                        ...(Array.isArray(usage.stateRequirements) ? { stateRequirements: usage.stateRequirements.filter((requirement: Record<string, any>) => requirement.factId !== factId) } : {}),
                    }));
                }
                for (const subject of clipRows(draft.director.source.subject_registry)) for (const binding of clipRows(subject.pictureBindings)) {
                    if (binding.applicableState && Object.prototype.hasOwnProperty.call(binding.applicableState, factId)) {
                        const applicableState = { ...binding.applicableState };
                        delete applicableState[factId];
                        binding.applicableState = applicableState;
                    }
                }
            }
        } else {
            if (!change.value) throw new Error(`连续性条目 ${change.id} 缺少 value`);
            if (ledgerRowKey(change.value) !== change.id) throw new Error("连续性条目 ID 与变更目标不符");
            if (index < 0) collection.push(structuredClone(change.value)); else collection[index] = structuredClone(change.value);
        }
    }
    refreshSource(draft.director);
    projectDirector(draft);
}

export function patchSourceEntity(
    draft: EpisodeProductionData,
    op: Op<"patch_director_source">,
    ctx: Pick<EditContext, "allowMissingSourceEntityCreate">,
) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    patchDirectorSource(draft.director, op.entity, op.id, op.patch, ctx.allowMissingSourceEntityCreate);
}

export function setWorkflow(draft: EpisodeProductionData, op: Op<"set_director_workflow">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    if (Object.hasOwn(op.patch, "reviewApproval")) throw new Error("REVIEW_COMMAND_REQUIRED: 请使用正式制作审批接口确认或撤销");
    if (Object.hasOwn(op.patch, "finalCutpointReviews")) throw new Error("请通过切点复核操作保存结论");
    draft.director.workflow = { ...draft.director.workflow, ...op.patch };
}
