/**
 * 影策审计缺口 #6：按当前方案「一键重做参考图」的本地后端能力。
 *
 * 复用已验证的四步真链路（backend/scratch_regen_all_refs.ts）：
 *   1) POST /canvas/generation {mode:"image", model:"engine-local::2.1", size:"1536x864", count:1}
 *   2) 轮询任务到 succeeded，取 task.result.media[0].storageKey
 *   3) POST /drama/pipeline/assets/bind-image 真写回制作稿 + 实体节点
 *   4) POST /drama/:dramaId/cast/:assetId/restyle 标脏引用段（默认开启）
 *
 * 反查策略：遍历剧目各集 episode_productions，从 draft/published.director.assets[assetId]
 * 找资产卡（prompt/description/assetKind/viewLayout），同时兼容 source.asset_cards /
 * source.asset_plan（有的剧目 assets 被编译清空但计划还在）。画布实体节点优先用卡上的
 * nodeId，否则复用 findPipelineAssetEntityNode（按 entityId / 名称 / 唯一候选），
 * 找不到就明确报错，绝不把图写到别的实体上。
 *
 * 出图失败 / 超时 / 无媒体时不写回、不标脏，返回明确错误。
 */
import crypto from "node:crypto";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import {
  ASSET_SCHEMES,
  defaultSchemeFor,
  renderAssetPromptWithTemplate,
  schemeAppliesTo,
  type AssetPromptTemplates,
  type AssetSchemeId,
} from "@basketikun/canvas-agent/drama/asset-spec";
import { withArtStyle } from "@basketikun/canvas-agent/drama/art-style";
import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";
import type { BackendDatabase } from "../db.js";
import type { Stores } from "../stores/types.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { reserveSharedImageIntent, commitSharedImageIntent, readSharedImageIntent } from "../drama/shared-image-intent.js";
import { readLocalImageTarget, reserveLocalImageIntent, getLocalImageIntent, commitLocalImageIntent, priorLocalImageTask, type LocalImageTarget } from "../drama/local-image-intent.js";
import { imageStorageKey } from "../drama/reference-storage.js";
import { decodeStoredJson } from "../json-storage.js";
import { resolveDramaArtStyleByDb } from "../drama/art-style.js";
import {
  adoptSharedAssetImage,
  bindPipelineAssetImage,
  findPipelineAssetEntityNode,
  generatedMediaStorageKey,
  readArchivedImage,
} from "../drama/pipeline-asset-image.js";
import { productionCanvasContext } from "../drama/production-canvas.js";
import { resolveExactSharedIdentity, type ExactSource, type SharedKind } from "../drama/shared-identity.js";
import {
  applyRestylePlan,
  makeActiveTaskChecker,
  planRestyle,
} from "./drama-restyle-routes.js";

type Row = Record<string, any>;

const str = (value: unknown): string => value === undefined || value === null ? "" : String(value).trim();
const obj = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value)
    ? value.filter((item): item is Row => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
const pick = (...values: unknown[]): string => {
    for (const value of values) {
        const text = str(value);
        if (text) return text;
    }
    return "";
};
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 影策本地已验证的图片模型与资产参考图画幅（横版 16:9）。 */
export const DEFAULT_REFERENCE_IMAGE_MODEL = "engine-local::2.1";
export const DEFAULT_REFERENCE_IMAGE_SIZE = "1536x864";

export const regenerateReferenceSchema = z.object({
    /** Automatic first-image intent; manual regenerate remains a new action. */
    ensureOnly: z.literal(true).optional(),
    ensureLocalOnly: z.literal(true).optional(),
    /** 显式提示词：整体覆盖资产卡提示词（不自动套用剧目画风）。 */
    prompt: z.string().max(8000).optional(),
    /** 画风：缺省取剧目 topic.artStyle，仅供模板撰写使用；显式提示词仅应用同一请求显式指定的样式。 */
    artStyle: z.string().max(500).optional(),
    size: z.string().regex(/^\d{2,5}x\d{2,5}$/).optional(),
    model: z.string().min(1).optional(),
    /** 默认 true：成功后把引用该资产的剧情段标脏。 */
    restyleSegments: z.boolean().default(true),
    /** 指定归属分集；不传时按资产卡所在集自动反查。 */
    episodeId: z.string().min(1).optional(),
    /** 剧目参考图提示词模板（角色/场景/道具/默认）；不传则用内置方案模板。 */
    assetPromptTemplates: z.object({
        default: z.string().max(8000).optional(),
        character: z.string().max(8000).optional(),
        scene: z.string().max(8000).optional(),
        prop: z.string().max(8000).optional(),
    }).strict().optional(),
}).strict();

export type RegenerateReferenceInput = z.infer<typeof regenerateReferenceSchema> & {
    dramaId: string;
    assetId: string;
};

export type RegenerateReferenceDeps = {
    db: BackendDatabase;
    stores: Stores;
    generation: CanvasGenerationService;
    /** 重做指定参考图不改变全剧暂停状态。 */
    requestWork?: (dramaId: string) => void;
    /** 缺少正式实体节点时，用现成 prepareTargets 幂等补齐（只用 asset: 目标，不造节点身份）。 */
    prepareAssetNode?: (episodeId: string, assetId: string) => Promise<void>;
};

export type RegenerateReferenceOptions = {
    /** 等待出图上限，默认 10 分钟。 */
    timeoutMs?: number;
    /** 轮询间隔，默认 2 秒。 */
    pollIntervalMs?: number;
    /** 提交任务的瞬时错误重试次数（开发重载等）。 */
    startRetries?: number;
};

export type RegenerateReferenceResult = {
    ok: true;
    storageKey: string;
    episodeId: string;
    nodeId: string;
    assetId: string;
    taskId: string;
    affectedSegments: number;
    reused?: boolean;
};

export class RegenerateReferenceError extends Error {
    readonly status: number;
    readonly details: Row;
    constructor(message: string, status = 500, details: Row = {}) {
        super(message);
        this.name = "RegenerateReferenceError";
        this.status = status;
        this.details = details;
    }
}

type LocatedAsset = {
    episodeId: string;
    canvasId: string;
    nodeId: string;
    kind: "character" | "scene" | "prop";
    name: string;
    /** 资产卡设定文本（方案模板的 appearance）。 */
    appearance: string;
    scheme: AssetSchemeId;
    groupId: string;
    /**
     * 已接共享来源的资产：生成必须落在共享画布 canonical 节点，再由 adopt 回源传播到各集，
     * 不能写进分集引用节点（generation-service 也会拒绝 writeBackToTarget）。
     */
    sharedSource?: ExactSource;
    sharedSources?: ExactSource[];
};

const KINDS = ["character", "scene", "prop"] as const;
const kindOf = (value: string): "character" | "scene" | "prop" | "" =>
    (KINDS as readonly string[]).includes(value) ? value as "character" | "scene" | "prop" : "";

function readProduction(db: BackendDatabase, episodeId: string): { draft: Row; published: Row | null } | null {
    const row = db.db.prepare("SELECT revision, draft_json, published_json FROM episode_productions WHERE episode_id=?")
        .get(episodeId) as { draft_json: unknown; published_json: unknown } | undefined;
    if (!row) return null;
    try {
        const draft = decodeStoredJson<Row>(row.draft_json);
        const published = row.published_json == null ? null : decodeStoredJson<Row>(row.published_json);
        return { draft, published };
    } catch {
        return null;
    }
}

/**
 * 从剧目各集反查资产卡 + 归属画布实体节点。显式 episodeId 优先，找不到不静默跳到别的集。
 */
export function locateDramaAssetForRegeneration(db: BackendDatabase, dramaId: string, assetId: string,
    preferredEpisodeId?: string): LocatedAsset {
    const episodes = db.listDramaEpisodes(dramaId) || [];
    // 指定 episodeId 时只在指定集内反查，找不到就明确报错，不静默跳到别的集。
    const ordered = preferredEpisodeId
        ? episodes.filter(episode => episode.id === preferredEpisodeId)
        : episodes;
    for (const episode of ordered) {
        const stored = readProduction(db, episode.id);
        if (!stored) continue;
        for (const production of [stored.draft, stored.published]) {
            if (!production) continue;
            const director = obj(production.director);
            const card = obj(obj(director.assets)[assetId]);
            const source = obj(director.source);
            const planRows = [...rows(source.asset_cards), ...rows(source.asset_plan)];
            // asset_cards 里可能只有 id 的空壳条目；它排在前面会把 asset_plan 的 entity_id/asset_name
            // 覆盖掉，导致下面找不到 production-entity 节点（REGEN_NODE_NOT_FOUND）。优先选有身份信息的条目。
            const sameId = (item: Row) => str(item.id || item.asset_id) === assetId;
            const sameIdRows = planRows.filter(sameId);
            const plan = sameIdRows.find(item => Boolean(str(item.entity_id || item.entityId || item.asset_name || item.name || item.characterName)))
                || sameIdRows[0] || {};
            if (!Object.keys(card).length && !Object.keys(plan).length) continue;

            const merged: Row = { ...plan, ...card };
            const kind = kindOf(pick(merged.assetKind, merged.asset_kind, merged.kind)) as LocatedAsset["kind"]
                || kindOf(pick(assetId.match(/^asset-([a-z]+)-/)?.[1]));
            if (!kind) continue;

            const canvasId = str(episode.canvasId) || str(db.getDramaEpisode(episode.id)?.canvasId);
            if (!canvasId) throw new RegenerateReferenceError(
                `REGEN_ASSET_NO_CANVAS: 资产 ${assetId} 所在分集 ${episode.id} 还没有画布`, 404);

            const nodeId = pick(merged.nodeId, merged.node_id, obj(merged.selectedResult).nodeId);
            let resolvedNodeId = nodeId;
            if (!resolvedNodeId) {
                const canvas = db.getCanvasProject(canvasId);
                // 道具没有 asset_plan.entity_id：productionEntities 定义其实体 ID 就是 asset_plan.id/asset_id，
                // 节点 metadata.productionEntity.entityId 也写的是同一个值（entity-nodes.ts）。这里把契约真值
                // 喂给精确匹配，避免退化成按名称猜（多道具/名称不一致时会找不到或写错节点）。
                const entityId = pick(merged.entity_id, merged.entityId, obj(merged.productionEntity).entityId)
                    || (kind === "prop" ? assetId : "");
                const entity = findPipelineAssetEntityNode(canvas?.nodes, {
                    kind,
                    name: pick(merged.asset_name, merged.name, merged.assetName, merged.characterName),
                    entityId,
                });
                if (!entity) throw new RegenerateReferenceError(
                    `REGEN_NODE_NOT_FOUND: 找不到资产 ${assetId}（${kind}）的 production-entity 节点，请在画布先定位该设定`, 404);
                resolvedNodeId = entity.id;
            }

            const rawScheme = pick(merged.viewLayout, merged.view_layout, plan.view_layout);
            const scheme = (rawScheme && schemeAppliesTo(rawScheme as AssetSchemeId, kind)
                ? rawScheme : defaultSchemeFor(kind)) as AssetSchemeId;
            const appearance = pick(merged.prompt, merged.description, merged.purpose, plan.description, plan.prompt);
            // Retain the complete stored shared identity. The episode asset's ID is generally
            // not the shared library ID. A malformed reference cannot fall back to local generation.
            const sharedSources = sameIdRows.filter(item => item.sharedSource != null).map(item => {
                const raw = obj(item.sharedSource);
                const source: ExactSource = { dramaId: str(raw.dramaId), assetId: str(raw.assetId),
                    sourceProjectId: str(raw.sourceProjectId), sourceNodeId: str(raw.sourceNodeId) };
                if (!source.dramaId || !source.assetId || !source.sourceProjectId || !source.sourceNodeId)
                    throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 已接共享资产缺少完整来源标识", 409);
                return source;
            });
            const sharedSource = sharedSources[0];
            return {
                episodeId: episode.id, canvasId, nodeId: resolvedNodeId, kind,
                name: pick(merged.asset_name, merged.name, merged.assetName, merged.title, assetId),
                appearance, scheme,
                groupId: pick(merged.groupId, merged.group_id, merged.characterAssetId),
                ...(sharedSource ? { sharedSource, sharedSources } : {}),
            };
        }
    }
    throw new RegenerateReferenceError(
        `REGEN_ASSET_NOT_FOUND: 剧目 ${dramaId} 下找不到资产卡 ${assetId}${preferredEpisodeId ? `（分集 ${preferredEpisodeId}）` : ""}`, 404);
}

/** 组装真实出图提示词：显式 prompt 直接覆盖；否则按剧目模板（缺省回退内置方案模板）拼装资产卡设定。 */
export function buildRegeneratePrompt(located: LocatedAsset, input: RegenerateReferenceInput,
    artStyle: string, language: string, templates?: AssetPromptTemplates): string {
    if (input.prompt?.trim()) return withArtStyle(input.prompt, input.artStyle, language);
    const schemeInfo = ASSET_SCHEMES.find((s) => s.id === located.scheme);
    const rendered = renderAssetPromptWithTemplate(located.kind, located.name, located.appearance, located.scheme,
        templates ?? input.assetPromptTemplates, {
            项目画风: artStyle,
            资产名称: located.name,
            资产设定: located.appearance,
            方案名称: schemeInfo?.name || located.scheme,
            方案要求: schemeInfo?.frameHint || "",
            language,
        });
    return rendered.prompt;
}

const TRANSIENT = /正在开发重载|开发重载|BACKEND_OUTCOME_UNKNOWN|socket hang up|ECONNRESET|ETIMEDOUT/i;

async function startImage(generation: CanvasGenerationService, command: CanvasGenerationCommand,
    retries: number): Promise<string> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const started = await generation.start(command);
            const taskId = str(started?.taskId);
            if (!taskId) throw new RegenerateReferenceError("REGEN_NO_TASK: 出图任务没有返回 taskId", 502);
            return taskId;
        } catch (error) {
            lastError = error;
            const message = error instanceof Error ? error.message : String(error);
            // command.idempotencyKey 固定，重载重试只会复用同一任务，不会重复提交。
            if (attempt >= retries || !TRANSIENT.test(message)) break;
            await sleep(Math.min(15000, 2000 * (attempt + 1)));
        }
    }
    throw new RegenerateReferenceError(
        `REGEN_IMAGE_START_FAILED: ${lastError instanceof Error ? lastError.message : String(lastError)}`, 502);
}

async function waitImage(stores: Stores, taskId: string, timeoutMs: number, pollIntervalMs: number): Promise<Row> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
        const task = obj(stores.tasks.get(taskId));
        const status = str(task.status).toLowerCase();
        if (["succeeded", "success", "completed"].includes(status)) return task;
        if (["failed", "error", "canceled", "cancelled"].includes(status)) {
            throw new RegenerateReferenceError(
                `REGEN_IMAGE_FAILED: 任务 ${taskId} 出图失败：${str(task.error).slice(0, 200)}`, 502, { taskId });
        }
        await sleep(pollIntervalMs);
    }
    throw new RegenerateReferenceError(`REGEN_IMAGE_TIMEOUT: 任务 ${taskId} 等待 ${timeoutMs}ms 仍未完成`, 504, { taskId });
}

/**
 * 脸锁接线：角色节点 characterImages 的 primary 图（canonical 正脸，characterPrimaryIndex 缺省 0）。
 * 重 roll 时作为参考图，让同一角色跨代/跨集复用同一张脸；首代（无既有图）返回 undefined。
 */
function characterFaceReference(metadata: Row, nodeId: string): Row | undefined {
    const images = rows(metadata.characterImages);
    const rawIndex = Number(metadata.characterPrimaryIndex);
    const primaryIndex = Number.isFinite(rawIndex) && rawIndex >= 0 ? Math.min(Math.trunc(rawIndex), Math.max(images.length - 1, 0)) : 0;
    const canonical = images[primaryIndex];
    const storageKey = canonical && typeof canonical.storageKey === 'string' ? canonical.storageKey.trim() : '';
    if (!storageKey) return undefined;
    const id = canonical.id === undefined || canonical.id === null ? '' : String(canonical.id);
    return { storageKey, sourceNodeId: nodeId, ...(id ? { id } : {}) };
}

/** The normal image dispatcher may create a separate result node. Its exact
 * deterministic ID plus the frozen sourceNodeId proves the original entity. */
export function matchesAssetImageTask(task:Row,id:string,projectId:string,sourceNodeId:string){
    return task.id===id&&task.kind==="canvas-image"&&task.projectId===projectId&&(
        task.nodeId===sourceNodeId||
        task.nodeId==="image-"+id&&task.input?.sourceNodeId===sourceNodeId
    );
}

/** Automatic local first image. Persist before POST, then only observe the exact
 * task after a lost process/HTTP reply. Never adopt against a different entity. */
async function ensureLocalAssetImage(deps:RegenerateReferenceDeps,input:RegenerateReferenceInput,located:LocatedAsset,options:RegenerateReferenceOptions):Promise<RegenerateReferenceResult>{
    const {db,stores,generation}=deps;
    const target:LocalImageTarget={dramaId:input.dramaId,episodeId:located.episodeId,assetId:input.assetId,
        projectId:located.canvasId,nodeId:located.nodeId,kind:located.kind};
    const before=readLocalImageTarget(db,target);
    const existing=getLocalImageIntent(db,target);
    const result=(key:string,taskId:string,reused:boolean):RegenerateReferenceResult=>({ok:true,storageKey:key,taskId,episodeId:target.episodeId,
        nodeId:target.nodeId,assetId:target.assetId,affectedSegments:0,...(reused?{reused:true}:{})});
    if(before.storageKey){
        try{readArchivedImage(db,before.storageKey,"PIPELINE_ASSET_IMAGE");}
        catch{throw new RegenerateReferenceError("LOCAL_IMAGE_MEDIA_UNVERIFIED: 当前图片归档不可用，请核对或明确重做",409);}
        // If the dispatcher has already finalized the selected image, recover
        // that exact evidence. Existing user selections are never replaced.
        if(!existing||existing.state==="committed"||before.selectedTaskId!==existing.task_id)
            return result(before.storageKey,before.selectedTaskId,true);
    }
    if(!existing){
        const oldTask=priorLocalImageTask(db,target);
        if(oldTask)throw new RegenerateReferenceError(oldTask.active
            ?"LOCAL_IMAGE_RECEIPT_PENDING: 已有旧版生图任务，等待其原结果"
            :"LOCAL_IMAGE_RECEIPT_UNVERIFIED: 存在旧版任务但未核实当前选图，请核对原结果或明确重做",409,{taskId:oldTask.id});
    }
    if(!existing && (!str(input.model)||!str(input.prompt)))
        throw new RegenerateReferenceError("ASSET_IMAGE_MODEL_MISSING: 补图需要图片模型和已撰写提示词",400);
    const claim=reserveLocalImageIntent(db,target,before.fingerprint);
    const id=claim.intent.task_id;
    if(claim.intent.fingerprint!==before.fingerprint)
        throw new RegenerateReferenceError("LOCAL_IMAGE_TARGET_CONFLICT: 原任务资产输入已变化，保留原凭证",409,{taskId:id});
    if(claim.intent.state==="committed")
        throw new RegenerateReferenceError("LOCAL_IMAGE_MEDIA_UNVERIFIED: 已完成首图但当前选图不可用，请核对",409,{taskId:id});
    if(claim.maySubmit){
        if(readLocalImageTarget(db,target).fingerprint!==before.fingerprint)
            throw new RegenerateReferenceError("LOCAL_IMAGE_TARGET_CONFLICT: 资产输入已变化",409,{taskId:id});
        let started:string;
        try{started=await startImage(generation,{mode:"image",projectId:target.projectId,nodeId:target.nodeId,
            model:input.model!,prompt:input.prompt!,count:1,size:input.size||DEFAULT_REFERENCE_IMAGE_SIZE,idempotencyKey:id},0);}
        catch{throw new RegenerateReferenceError("LOCAL_IMAGE_RECEIPT_PENDING: 原提交未核实，不重复提交",409,{taskId:id});}
        if(started!==id)throw new RegenerateReferenceError("LOCAL_IMAGE_RECEIPT_PENDING: 返回了不同任务号，不重复提交",409,{taskId:id});
    }else if(!stores.tasks.get(id)){
        const expired=stores.tasks.getTombstone?.(id)||Date.now()-Date.parse(claim.intent.created_at)>5*60_000;
        throw new RegenerateReferenceError(expired?"LOCAL_IMAGE_RECEIPT_UNVERIFIED: 原任务无法核实，请明确重做":"LOCAL_IMAGE_RECEIPT_PENDING: 等待原任务回执",409,{taskId:id});
    }
    let task:Row;
    try{task=await waitImage(stores,id,options.timeoutMs??10*60_000,options.pollIntervalMs??2000);}
    catch(error){if(error instanceof RegenerateReferenceError&&error.message.startsWith("REGEN_IMAGE_FAILED:"))
        throw new RegenerateReferenceError("LOCAL_IMAGE_TERMINAL_FAILURE: 原任务未成功，请明确重做",409,{taskId:id});throw error;}
    if(!matchesAssetImageTask(task,id,target.projectId,target.nodeId))
        throw new RegenerateReferenceError("LOCAL_IMAGE_TARGET_CONFLICT: 原任务归属无法核验",409,{taskId:id});
    const key=generatedMediaStorageKey(task);
    if(!key)throw new RegenerateReferenceError("LOCAL_IMAGE_MEDIA_UNVERIFIED: 原任务无归档媒体",409,{taskId:id});
    const after=readLocalImageTarget(db,target);
    if(after.fingerprint!==claim.intent.fingerprint || after.storageKey && after.storageKey!==key)
        throw new RegenerateReferenceError("LOCAL_IMAGE_TARGET_CONFLICT: 原任务已归档但当前选图或输入变化",409,{taskId:id,storageKey:key});
    // Guard again inside the existing bind transaction (including across-process
    // edits). The archived output remains available if selection changed.
    bindPipelineAssetImage(db,{episodeId:target.episodeId,assetId:target.assetId,nodeId:target.nodeId,storageKey:key,taskId:id,source:"canvas",
        expectedLocalImage:{target,fingerprint:claim.intent.fingerprint}});
    commitLocalImageIntent(db,target,id,key);
    return result(key,id,!claim.maySubmit);
}

/** 单资产「按当前方案一键重做参考图」完整链路。失败不写回、不标脏。 */
export async function regenerateDramaAssetReference(deps: RegenerateReferenceDeps, input: RegenerateReferenceInput,
    options: RegenerateReferenceOptions = {}): Promise<RegenerateReferenceResult> {
    const { db, stores, generation } = deps;
    let located: LocatedAsset;
    try {
        located = locateDramaAssetForRegeneration(db, input.dramaId, input.assetId, input.episodeId);
    } catch (error) {
        // 缺正式实体节点时不猜节点、也不写字段：用现成 prepareTargets 补节点后重试一次。
        if (!deps.prepareAssetNode || !input.episodeId || !String(error).includes("REGEN_NODE_NOT_FOUND")) throw error;
        await deps.prepareAssetNode(input.episodeId, input.assetId);
        located = locateDramaAssetForRegeneration(db, input.dramaId, input.assetId, input.episodeId);
    }
    if(input.ensureLocalOnly){
        if(input.ensureOnly || located.sharedSource || !input.episodeId)
            throw new RegenerateReferenceError("LOCAL_IMAGE_TARGET_CONFLICT: 仅能补齐已明确登记的本地资产",409);
        return ensureLocalAssetImage(deps,input,located,options);
    }
    if (input.ensureOnly && !located.sharedSource) throw new RegenerateReferenceError("SHARED_IMAGE_INTENT_CONFLICT: 自动共享补图必须有已登记的共享来源",409);
    const profile = resolveDramaArtStyleByDb(db, input.dramaId);
    const artStyle = str(input.artStyle) || profile.artStyle;
    const prompt = buildRegeneratePrompt(located, input, artStyle, profile.language);
    if (!input.ensureOnly && !prompt) throw new RegenerateReferenceError("REGEN_PROMPT_EMPTY: 资产卡没有可用提示词", 400);
    if (!input.ensureOnly && !located.appearance && !str(input.prompt)) {
        throw new RegenerateReferenceError(
            `REGEN_PROMPT_EMPTY: 资产 ${input.assetId} 的设定描述为空，请先补充资产卡提示词`, 400);
    }

    // 已接共享来源：生成前以正式分集和完整来源四元组验证。不得用分集计划 ID 冒充库 ID。
    if (located.sharedSource) {
        const resolveEpisodeSource = () => {
            const latest = locateDramaAssetForRegeneration(db, input.dramaId, input.assetId, located.episodeId);
            if (!latest.sharedSource) throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 分集已解除共享来源", 409);
            const sources = (latest.sharedSources || [latest.sharedSource]).map(source => verifiedSharedSource(db,
                source, located.kind, { kind: "episode", id: located.episodeId }));
            if (sources.some(source => !sameIdentity(source.canonical, sources[0].canonical)))
                throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 分集资产记录的共享来源不一致", 409);
            return sources[0];
        };
        const source = resolveEpisodeSource();
        const shared = await regenerateSharedCanvasAsset(deps, input.dramaId, {
            assetId: source.canonical.assetId,
            canvasId: source.canonical.sourceProjectId,
            nodeId: source.canonical.sourceNodeId,
            prompt,
            kind: located.kind,
        }, { artStyle: str(input.artStyle), model: input.model, size: input.size } as Parameters<typeof regenerateSharedCanvasAsset>[3], options, located.appearance, () => {
            if (!sameIdentity(resolveEpisodeSource().canonical, source.canonical))
                throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 生成期间分集共享来源发生变化", 409);
        }, input.ensureOnly === true);
        let affectedSegments = 0;
        if (!input.ensureOnly && input.restyleSegments !== false) {
            const plan = planRestyle(db, {
                assetId: input.assetId, groupId: located.groupId, dramaId: input.dramaId,
                restyleSegments: true, isActive: makeActiveTaskChecker(stores, db),
            });
            affectedSegments = applyRestylePlan(db, plan, `${input.dramaId}\0${input.assetId}\0${shared.taskId}`).marked;
        }
        return { ok: true, storageKey: shared.storageKey, episodeId: located.episodeId,
            nodeId: shared.nodeId, assetId: input.assetId, taskId: shared.taskId, affectedSegments,
            ...("reused" in shared && shared.reused ? {reused:true} : {}) };
    }

    // 只提交已验证的指定参考图，不恢复整剧。
    deps.requestWork?.(input.dramaId);
    // 每次点击都是一次真实重做；idempotencyKey 用本次请求的随机值，只保护提交阶段的重试。
    // 脸锁接线：实体节点已有 canonical 正脸时挂成参考图，重 roll 复用同一张脸；首代无图则不挂。
    const faceNode = (db.getCanvasProject(located.canvasId)?.nodes as Row[] || []).find(item => String(item.id) === located.nodeId);
    const faceReference = faceNode ? characterFaceReference(obj(faceNode.metadata), located.nodeId) : undefined;
    const command: CanvasGenerationCommand = {
        mode: "image",
        projectId: located.canvasId,
        nodeId: located.nodeId,
        model: str(input.model) || DEFAULT_REFERENCE_IMAGE_MODEL,
        prompt,
        count: 1,
        size: str(input.size) || DEFAULT_REFERENCE_IMAGE_SIZE,
        idempotencyKey: `drama-asset-regen:${crypto.randomUUID()}`,
        ...(faceReference ? { references: [faceReference] } : {}),
    };
    const taskId = await startImage(generation, command, options.startRetries ?? 2);
    const task = await waitImage(stores, taskId, options.timeoutMs ?? 10 * 60 * 1000, options.pollIntervalMs ?? 2000);
    const storageKey = generatedMediaStorageKey(task);
    if (!storageKey) throw new RegenerateReferenceError(
        `REGEN_NO_MEDIA: 任务 ${taskId} 没有产出 storageKey`, 502, { taskId });

    // 只有拿到真实归档媒体才写回；bind 内部会再次校验 media_files 与 sha256。
    try {
        bindPipelineAssetImage(db, {
            episodeId: located.episodeId, assetId: input.assetId, nodeId: located.nodeId, storageKey, taskId,
        });
    } catch (error) {
        throw new RegenerateReferenceError(
            `REGEN_BIND_FAILED: ${error instanceof Error ? error.message : String(error)}`, 500, { taskId, storageKey });
    }

    let affectedSegments = 0;
    if (input.restyleSegments !== false) {
        const plan = planRestyle(db, {
            assetId: input.assetId,
            groupId: located.groupId,
            dramaId: input.dramaId,
            restyleSegments: true,
            isActive: makeActiveTaskChecker(stores, db),
        });
        affectedSegments = applyRestylePlan(db, plan, `${input.dramaId}\0${input.assetId}\0${taskId}`).marked;
    }
    return {
        ok: true, storageKey, episodeId: located.episodeId, nodeId: located.nodeId,
        assetId: input.assetId, taskId, affectedSegments,
    };
}

/**
 * 批量真出图：复用单资产 regenerate 的同一条链路（出图 → 归档 → bind-image → 标脏），
 * 只在后端枚举资产并用受控并发池调度，避免前端串行 N 个长请求。
 * 每个资产仍是独立任务/日志，失败隔离；不新增任务表或假状态。
 */
const regenerateAllSchema = z.object({
    episodeId: z.string().min(1).optional(),
    assetIds: z.array(z.string().min(1)).optional(),
    force: z.boolean().default(false),
    restyleSegments: z.boolean().default(true),
    model: z.string().min(1).optional(),
    size: z.string().regex(/^\d{2,5}x\d{2,5}$/).optional(),
    artStyle: z.string().max(500).optional(),
    maxConcurrency: z.number().int().min(1).max(4).default(2),
    /** 共享画布资产由前端传 canonical 节点身份：必须在共享资产画布源节点生成，不在分集引用节点生成。 */
    sharedTargets: z.array(z.object({
        assetId: z.string().min(1),
        canvasId: z.string().min(1),
        nodeId: z.string().min(1),
        prompt: z.string().max(8000).optional(),
        kind: z.enum(["character", "scene", "prop"]).optional(),
    }).strict()).optional(),
}).strict();

type BatchTarget = { assetId: string; episodeId: string; hasImage: boolean; status: string;
    /** 已接共享来源时记录 canonical 画布/节点，批量生成同样落共享节点再回源。 */
    sharedSource?: { sourceProjectId: string; sourceNodeId: string } };

function listRegenerationTargets(db: BackendDatabase, dramaId: string, episodeId?: string, assetIds?: string[]): BatchTarget[] {
    const wanted = assetIds?.length ? new Set(assetIds) : null;
    const seen = new Set<string>();
    const targets: BatchTarget[] = [];
    // 归档集按已完成对待、画布只读：批量生成不得把它们重新拉起来（与流水线 retryFailed 同口径）。
    const archivedIds = new Set<string>();
    try {
        for (const [eid, summary] of Object.entries(db.listEpisodeProductionSummaries(dramaId))) {
            if (summary.archived) archivedIds.add(eid);
        }
    } catch { /* 汇总不可用时按未归档处理，不静默漏掉全部集 */ }
    for (const episode of db.listDramaEpisodes(dramaId) || []) {
        if (episodeId && episode.id !== episodeId) continue;
        if (archivedIds.has(episode.id)) continue;
        const stored = readProduction(db, episode.id);
        if (!stored) continue;
        for (const production of [stored.draft, stored.published]) {
            if (!production) continue;
            const director = obj(production.director);
            const source = obj(director.source);
            const planRows = [...rows(source.asset_cards), ...rows(source.asset_plan)];
            const assets = obj(director.assets);
            const ids = [...new Set([...Object.keys(assets), ...planRows.map(item => str(item.id || item.asset_id)).filter(Boolean)])];
            for (const id of ids) {
                if (wanted && !wanted.has(id)) continue;
                if (seen.has(id)) continue;
                const card = obj(assets[id]);
                const plan = planRows.find(item => str(item.id || item.asset_id) === id) || {};
                const merged: Row = { ...plan, ...card };
                const kind = kindOf(pick(merged.assetKind, merged.asset_kind, merged.kind))
                    || kindOf(pick(id.match(/^asset-([a-z]+)-/)?.[1]));
                if (!kind) continue;
                seen.add(id);
                const status = str(pick(merged.status, card.status));
                // sharedSource 只写在 asset_plan；asset_cards 空壳条目也要认，按同 ID 任意条目取。
                const rawShared = planRows.filter(item => str(item.id || item.asset_id) === id)
                    .map(item => item.sharedSource).find(value => value && typeof value === "object") as Row | undefined;
                const sharedSource = rawShared && str(rawShared.sourceProjectId) && str(rawShared.sourceNodeId)
                    ? { sourceProjectId: str(rawShared.sourceProjectId), sourceNodeId: str(rawShared.sourceNodeId) }
                    : undefined;
                targets.push({ assetId: id, episodeId: episode.id, status, hasImage: Boolean(str(merged.storageKey || card.storageKey)),
                    ...(sharedSource ? { sharedSource } : {}) });
            }
        }
    }
    return targets;
}

type SharedTarget = NonNullable<z.infer<typeof regenerateAllSchema>["sharedTargets"]>[number];

/**
 * 剥掉提示词里的画风后缀行，只保留资产设定本体。
 * 共享节点的描述是"唯一内容源"，写回时不能把全剧画风叠进设定文本，否则下次生成会再叠一层。
 */
function withoutArtStyleSuffix(prompt: string): string {
    const lines = String(prompt || "").split("\n");
    const kept = lines.filter(line => !/全片统一画风\s*[:：]/.test(line) && !/^Art style \(whole series/.test(line.trim()));
    return kept.join("\n").trim();
}

/**
 * 共享资产参考图必须在剧目共享资产画布的 canonical 节点上生成，再 adopt 回源节点并传播到分集；
 * 不能写进分集的 sharedAssetOrigin 引用节点（generation-service 也会拒绝 writeBackToTarget）。
 */
function sameIdentity(a: ExactSource, b: ExactSource) {
    return a.dramaId === b.dramaId && a.assetId === b.assetId && a.sourceProjectId === b.sourceProjectId && a.sourceNodeId === b.sourceNodeId;
}
function verifiedSharedSource(db: BackendDatabase, source: ExactSource, kind: SharedKind, consumerOwner: { kind: "episode" | "canvas"; id: string }) {
    const proof = resolveExactSharedIdentity(db, { ...source, kind, consumerOwner });
    if (proof.status !== "resolved") throw new RegenerateReferenceError(`${proof.code}: 共享资产身份未核实，未提交新任务`, 409);
    return proof;
}
async function regenerateSharedCanvasAsset(deps: RegenerateReferenceDeps, dramaId: string, target: SharedTarget,
    input: z.infer<typeof regenerateAllSchema>, options: RegenerateReferenceOptions, descriptionOverride?: string,
    verifyConsumer?: () => void, ensureOnly = false) {
    if (productionCanvasContext(deps.db, target.canvasId).role !== "shared-assets"
        || deps.db.getDramaIdByCanvasId(target.canvasId) !== dramaId) {
        throw new RegenerateReferenceError("SHARED_REGEN_NOT_SHARED_CANVAS: 目标不是本剧目的共享资产画布", 409);
    }
    const requested = (deps.db.getCanvasProject(target.canvasId)?.nodes as Row[] || []).find(item => String(item.id) === target.nodeId);
    const kind = target.kind || kindOf(String(requested?.type || ""));
    if (!kind) throw new RegenerateReferenceError("SHARED_REGEN_NODE_TYPE: 共享资产节点类型不受支持", 409);
    const supplied: ExactSource = { dramaId, assetId: target.assetId, sourceProjectId: target.canvasId, sourceNodeId: target.nodeId };
    const owner = { kind: "canvas" as const, id: target.canvasId };
    const proof = verifiedSharedSource(deps.db, supplied, kind, owner);
    const { sourceProjectId: canvasId, sourceNodeId: nodeId } = proof.canonical;
    const canonicalNode = () => (deps.db.getCanvasProject(canvasId)?.nodes as Row[] || []).find(item => String(item.id) === nodeId);
    const node = canonicalNode();
    if (!node || node.type !== kind) throw new RegenerateReferenceError("SHARED_REGEN_NODE_TYPE: 正式共享资产节点类型不受支持", 409);
    const verifySource = () => {
        const current = verifiedSharedSource(deps.db, supplied, kind, owner);
        if (!sameIdentity(current.canonical, proof.canonical) || current.identityRevision !== proof.identityRevision)
            throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 生成期间共享源身份已变化", 409);
        verifyConsumer?.();
        return current;
    };
    const metadata = obj(node.metadata);
    // The automatic path reads canonical content, not whichever episode happened
    // to claim it first. Reuse a readable current image even after an old task is pruned.
    const currentKey = imageStorageKey(metadata);
    if (ensureOnly && currentKey) {
        try {
            readArchivedImage(deps.db,currentKey,"SHARED_ASSET_ADOPT");
            verifySource();
            return {storageKey:currentKey,taskId:str(metadata.generationTaskId),nodeId,reused:true,canvasRevision:Number(deps.db.getCanvasProjectRevision(canvasId)||0)};
        } catch (error) {
            if (error instanceof RegenerateReferenceError) throw error;
            throw new RegenerateReferenceError("SHARED_IMAGE_MEDIA_UNVERIFIED: 已登记的参考图归档不可用，请核对或明确重做",409);
        }
    }
    const explicit = !ensureOnly && target.prompt?.trim() ? target.prompt : undefined;
    const base = explicit ?? pick(metadata[`${kind}Description`], metadata.prompt, metadata.title, node.title);
    if (!base) throw new Error("SHARED_REGEN_PROMPT_EMPTY: 共享资产没有可用提示词或设定描述");
    const style = str(input.artStyle) || (explicit ? "" : resolveDramaArtStyleByDb(deps.db, dramaId).artStyle);
    const scheme = defaultSchemeFor(kind);
    const prompt = ensureOnly ? renderAssetPromptWithTemplate(kind, str(node.title)||proof.canonical.assetId, base, scheme, undefined, {
        项目画风:style,资产名称:str(node.title)||proof.canonical.assetId,资产设定:base,
        方案名称:ASSET_SCHEMES.find(s=>s.id===scheme)?.name||scheme,方案要求:ASSET_SCHEMES.find(s=>s.id===scheme)?.frameHint||"",
        language:resolveDramaArtStyleByDb(deps.db, dramaId).language,
    }).prompt : withArtStyle(base, style);
    // 脸锁接线：共享画布 canonical 节点已有正脸时同样挂成参考图（共享节点就在本画布上取）。
    const faceReference = characterFaceReference(metadata, nodeId);
    if (ensureOnly && !str(input.model) && !readSharedImageIntent(deps.db,proof.canonical)) throw new RegenerateReferenceError("ASSET_IMAGE_MODEL_MISSING: 请先选择图片模型",400);
    const verifiedBefore = verifySource();
    if (ensureOnly && verifiedBefore.sourceRevision !== proof.sourceRevision)
        throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 共享源内容已变化，未提交",409);
    const claim = ensureOnly ? reserveSharedImageIntent(deps.db,proof.canonical,proof) : undefined;
    if (claim && claim.intent.identityRevision !== proof.identityRevision)
        throw new RegenerateReferenceError("SHARED_IMAGE_INTENT_CONFLICT: 原任务共享身份已变化",409,{taskId:claim.intent.taskId});
    if (claim?.intent.state === "committed")
        throw new RegenerateReferenceError("SHARED_IMAGE_MEDIA_UNVERIFIED: 已提交的首图凭证存在，但当前图片不可用；请核对原产物",409,{taskId:claim.intent.taskId,storageKey:claim.intent.storageKey});
    const command: CanvasGenerationCommand = {
        mode: "image", projectId: canvasId, nodeId,
        model: str(input.model) || DEFAULT_REFERENCE_IMAGE_MODEL,
        prompt, count: 1, size: str(input.size) || DEFAULT_REFERENCE_IMAGE_SIZE,
        idempotencyKey: claim?.intent.taskId ?? `drama-shared-regen:${crypto.randomUUID()}`,
        ...(faceReference ? { references: [faceReference] } : {}),
    };
    deps.requestWork?.(dramaId);
    verifySource();
    let taskId: string;
    if (claim && !claim.maySubmit) {
        taskId = claim.intent.taskId;
        // No submission by observers, including after a crash between reservation
        // and task creation. The task center can subsequently supply its receipt.
        if (!deps.stores.tasks.get(taskId)) {
            const expired = deps.stores.tasks.getTombstone?.(taskId)
                || Date.now()-Date.parse(claim.intent.createdAt)>5*60_000;
            throw new RegenerateReferenceError(expired
                ? "SHARED_IMAGE_RECEIPT_UNVERIFIED: 原首图请求无法核验，请核对历史任务或明确重做，不重复提交"
                : "SHARED_IMAGE_RECEIPT_PENDING: 原首图请求尚无可核对回执，不重复提交",409,{taskId});
        }
    } else {
        try { taskId = await startImage(deps.generation, command, claim ? 0 : options.startRetries ?? 2); }
        catch (error) {
            if (!claim) throw error;
            throw new RegenerateReferenceError("SHARED_IMAGE_RECEIPT_PENDING: 原始提交未核实，不重复提交",409,{taskId:claim.intent.taskId});
        }
        if (claim && taskId !== claim.intent.taskId)
            throw new RegenerateReferenceError("SHARED_IMAGE_RECEIPT_PENDING: 执行器返回的任务不匹配，未重复提交",409,{taskId:claim.intent.taskId});
    }
    let task: Row;
    try { task = await waitImage(deps.stores, taskId, options.timeoutMs ?? 10 * 60 * 1000, options.pollIntervalMs ?? 2000); }
    catch (error) {
        if (claim && error instanceof RegenerateReferenceError && error.message.startsWith("REGEN_IMAGE_FAILED:"))
            throw new RegenerateReferenceError("SHARED_IMAGE_TERMINAL_FAILURE: "+error.message+"；请核对或明确重做",409,{taskId});
        throw error;
    }
    if (claim && !matchesAssetImageTask(task,taskId,canvasId,nodeId))
        throw new RegenerateReferenceError("SHARED_IMAGE_INTENT_CONFLICT: 原任务归属无法核对",409,{taskId});
    const storageKey = generatedMediaStorageKey(task);
    if (!storageKey) throw new Error("SHARED_REGEN_NO_MEDIA: 任务没有产出 storageKey");
    // A generation might already have written the requested output through the dispatcher;
    // otherwise, do not replace a newer source selection made while the engine was running.
    let after: ReturnType<typeof verifySource>;
    try { after = verifySource(); }
    catch (error) {
        if (error instanceof RegenerateReferenceError) throw new RegenerateReferenceError(error.message,error.status,{taskId,storageKey});
        throw error;
    }
    const currentMetadata = obj(canonicalNode()?.metadata);
    const currentPrimary = kind === "character" ? currentMetadata.characterImages?.[Number(currentMetadata.characterPrimaryIndex || 0)]
        : currentMetadata[kind === "scene" ? "sceneImage" : "propImage"];
    if (after.sourceRevision !== (claim?.intent.sourceRevision ?? proof.sourceRevision) && currentPrimary?.storageKey !== storageKey)
        throw new RegenerateReferenceError("SHARED_SOURCE_CONFLICT: 生成期间共享源内容已变化，保留归档图片，不覆盖现有选择", 409, { taskId, storageKey });
    // The image dispatcher may have adopted this same task already (using the verified address).
    // Keep its exact task intent fingerprint: the full source tuple has just been proven above.
    const adopted = adoptSharedAssetImage(deps.db, { projectId: canvasId, nodeId, storageKey, taskId });
    // 提示词回写共享节点：分集里改过的设定要落到 canonical 节点（唯一内容源），
    // 由派生同步再传给各集。只写设定本体（去画风后缀），不写渲染后的整段模板。
    if (claim) {
        if (adopted.currentSelectionChanged) throw new RegenerateReferenceError("SHARED_IMAGE_INTENT_CONFLICT: 原图已归档，当前选择已变化",409,{taskId,storageKey});
        commitSharedImageIntent(deps.db,proof.canonical,taskId,storageKey);
    }
    const description = withoutArtStyleSuffix(ensureOnly ? "" : str(descriptionOverride) || base);
    const descField = `${kind}Description`;
    if (!adopted.currentSelectionChanged && description && description !== str(metadata[descField]) && str(currentMetadata[descField]) === str(metadata[descField])) {
        try {
            deps.db.applyCanvasProjectOperations(canvasId, undefined, [{
                type: "update_node", id: nodeId,
                metadata: { [descField]: description, description },
            } as never], {
                operationId: `shared-regen-desc:${taskId}`, runtimeWrite: true,
                source: { kind: "system", clientId: "drama:shared-regenerate", label: "共享资产提示词回写" },
            });
        } catch { /* 描述回写失败不影响已归档的图；下次生成仍按资产卡提示词 */ }
    }
    return { storageKey, taskId, nodeId, canvasRevision: adopted.canvasRevision };
}

export async function regenerateAllDramaAssetReferences(deps: RegenerateReferenceDeps, dramaId: string,
    input: z.infer<typeof regenerateAllSchema>, options: RegenerateReferenceOptions) {
    const episodeTargets = listRegenerationTargets(deps.db, dramaId, input.episodeId, input.assetIds);
    let skipped = 0;
    type WorkItem = { scope: "episode"; target: BatchTarget } | { scope: "shared"; target: SharedTarget };
    const work: WorkItem[] = [];
    for (const target of episodeTargets) {
        if (!input.force && target.hasImage && target.status === "generated") { skipped++; continue; }
        work.push({ scope: "episode", target });
    }
    for (const target of input.sharedTargets || []) work.push({ scope: "shared", target });

    const results: Array<Record<string, unknown>> = [];
    let cursor = 0;
    const worker = async () => {
        while (cursor < work.length) {
            const item = work[cursor++];
            try {
                if (item.scope === "shared") {
                    const result = await regenerateSharedCanvasAsset(deps, dramaId, item.target, input, options);
                    results.push({ ok: true, scope: "shared", assetId: item.target.assetId, canvasId: item.target.canvasId,
                        nodeId: result.nodeId, storageKey: result.storageKey, taskId: result.taskId });
                    continue;
                }
                const result = await regenerateDramaAssetReference(deps, {
                    dramaId, assetId: item.target.assetId, episodeId: item.target.episodeId,
                    model: input.model, size: input.size, artStyle: input.artStyle,
                    restyleSegments: input.restyleSegments,
                }, options);
                results.push({ ok: true, scope: "episode", assetId: item.target.assetId, episodeId: item.target.episodeId,
                    storageKey: result.storageKey, taskId: result.taskId, nodeId: result.nodeId,
                    affectedSegments: result.affectedSegments });
            } catch (error) {
                results.push({ ok: false, scope: item.scope, assetId: item.target.assetId,
                    ...(item.scope === "shared" ? { canvasId: item.target.canvasId } : { episodeId: item.target.episodeId }),
                    error: error instanceof Error ? error.message : String(error),
                    ...(error instanceof RegenerateReferenceError ? error.details : {}) });
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(input.maxConcurrency, work.length || 1) }, () => worker()));
    const succeeded = results.filter(item => item.ok).length;
    return { ok: true, total: episodeTargets.length + (input.sharedTargets?.length || 0), succeeded,
        failed: results.length - succeeded, skipped, results };
}

/** HTTP 入口：注册到后端 Express app（与其余 drama 路由同在 src/index.ts 完成注册）。 */
export function registerDramaAssetRegenerateRoutes(router: Router, db: BackendDatabase, stores: Stores,
    generation: CanvasGenerationService, options: RegenerateReferenceOptions = {},
    requestWork?: (dramaId: string) => void,
    prepareAssetNode?: (episodeId: string, assetId: string) => Promise<void>) {
    const deps: RegenerateReferenceDeps = { db, stores, generation, requestWork, prepareAssetNode };
    router.post("/drama/:dramaId/assets/:assetId/regenerate-reference", async (req: Request, res: Response) => {
        const parsed = regenerateReferenceSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return void res.status(400).json({
                ok: false, error: parsed.error.issues.map(issue => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "),
            });
        }
        try {
            const result = await regenerateDramaAssetReference(deps, {
                dramaId: String(req.params.dramaId), assetId: String(req.params.assetId), ...parsed.data,
            }, options);
            res.json(result);
        } catch (error) {
            const failure = error instanceof RegenerateReferenceError ? error
                : new RegenerateReferenceError(error instanceof Error ? error.message : String(error), 500);
            res.status(failure.status).json({ ok: false, error: failure.message, ...failure.details });
        }
    });

    // 批量真出图：与单资产共用同一 service；按资产隔离失败，返回真实 storageKey/taskId。
    // 放在单资产路由之后注册，保持既有测试与调用方的路由顺序不变。
    router.post("/drama/:dramaId/assets/regenerate-reference-all", async (req: Request, res: Response) => {
        const parsed = regenerateAllSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({
            ok: false, error: parsed.error.issues.map(issue => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "),
        });
        try {
            const result = await regenerateAllDramaAssetReferences(deps,
                String(req.params.dramaId), parsed.data, options);
            res.json(result);
        } catch (error) {
            res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });
}
