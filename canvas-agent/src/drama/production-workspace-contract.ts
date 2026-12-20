import { z } from "zod";
import { productionReadSchema, productionReadQuery } from "./production-read.js";
const id = z.string().trim().min(1);
const owner = z.object({ kind: z.enum(["canvas", "episode", "scene"]), id }).strict();
const workOwner = z.object({ kind: z.enum(["canvas", "episode"]), id }).strict();
const episodeOwner = z.object({ kind: z.literal("episode"), id }).strict();
const productionWorkspaceSchemasAll = {
    production_hash_source: z.object({ source: z.record(z.unknown()) }).strict(),
    production_get_scene_work: workOwner.extend({ view: z.enum(["summary", "full"]).default("summary") }),
    production_start_shared_review: workOwner.extend({ operationId: id, expectedRevision: z.number().int().nonnegative(), model: id.optional(), effort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional() }),
    production_start_scene_work: workOwner.extend({ operationId: id, expectedRevision: z.number().int().nonnegative(), sceneIds: z.array(id).min(1), generateMedia: z.boolean().default(false), model: id.optional(), effort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional() }),
    production_resume_scene_work: workOwner.extend({ workId: id, expectedRevision: z.number().int().nonnegative(), operationId: id }),
    production_pause_scene_work: workOwner.extend({ workId: id, expectedRevision: z.number().int().nonnegative(), operationId: id }),
    production_review_scene_work: workOwner.extend({ workId: id.optional(), assetIds: z.array(id).min(1).optional(), expectedRevision: z.number().int().nonnegative(), operationId: id, inputHash: z.string().regex(/^[a-f0-9]{64}$/), verdict: z.enum(["approved", "rejected"]), evidence: id }),
    production_ensure_canvas: z.object({ kind: z.enum(["episode", "shared-assets", "scene"]), id }),
    production_get_canvas_context: z.object({ projectId: id }),
    production_list_scenes: z.object({ dramaId: id, episodeId: id.optional(), includeOrphaned: z.boolean().default(false), page: z.number().int().positive().default(1), pageSize: z.number().int().positive().max(100).default(20) }),
    production_sync_scenes: z.object({ kind: z.enum(["canvas", "episode"]), id, expectedRevision: z.number().int().nonnegative(), operationId: id }).strict(),
    production_get_scene: z.object({ sceneId: id }),
    production_get_scene_production: productionReadSchema.extend({ sceneId: id }),
    production_edit_scene_production: z.object({ sceneId: id, operationId: id, expectedRevision: z.number().int().nonnegative(), ops: z.array(z.record(z.unknown())).min(1) }),
    production_publish_scene_production: z.object({ sceneId: id, operationId: id, expectedRevision: z.number().int().nonnegative(), stage: z.enum(["script", "shots", "director"]) }),
    production_get_scene_readiness: z.object({ sceneId: id, source: z.enum(["draft", "published"]).optional() }),
    production_list_scene_versions: z.object({ sceneId: id }),
    production_get_scene_version: productionReadSchema.extend({ sceneId: id, version: z.number().int().positive() }),
    production_restore_scene_production: z.object({ sceneId: id, version: z.number().int().positive(), operationId: id, expectedRevision: z.number().int().nonnegative() }),
    production_prepare_targets: owner.extend({ expectedRevision: z.number().int().nonnegative(), operationId: id, targets: z.array(id).min(1) }),
    production_get_continuity: owner.extend({ snapshot: z.enum(["draft", "published"]).default("draft"), view: z.enum(["summary", "issues", "timeline", "shot"]).default("summary"), targetId: id.optional(), objectId: id.optional(), pageSize: z.number().int().positive().max(100).default(20), cursor: z.string().optional() }),
    production_check_continuity: owner.extend({ expectedRevision: z.number().int().nonnegative(), operationId: id, snapshot: z.enum(["draft", "published"]).optional(), targetIds: z.array(id).optional() }),
    production_get_shared_assets: owner,
    production_arrange_scene: owner.extend({ sceneId: id, expectedRevision: z.number().int().nonnegative(), operationId: id }),
};
// These HTTP endpoints are still used by saved clients. Their validation
// schemas must not disappear when the MCP catalog retires a tool name.
export const productionSceneWorkHttpSchemas = {
    start: productionWorkspaceSchemasAll.production_start_scene_work,
    resume: productionWorkspaceSchemasAll.production_resume_scene_work,
    pause: productionWorkspaceSchemasAll.production_pause_scene_work,
    review: productionWorkspaceSchemasAll.production_review_scene_work,
};
/** 已下线：新制作台按分集操作，场次制作族不再有调用方；continuity / shared_assets 等仍在用，所以按名字过滤而不是摘模块。 */
export const DEPRECATED_WORKSPACE_TOOLS = new Set<string>([
    "production_list_scenes", "production_get_scene", "production_get_scene_production",
    "production_edit_scene_production", "production_publish_scene_production", "production_get_scene_readiness",
    "production_list_scene_versions", "production_get_scene_version", "production_restore_scene_production",
    "production_get_scene_work", "production_start_scene_work", "production_pause_scene_work",
    "production_resume_scene_work", "production_review_scene_work", "production_arrange_scene",
]);
export const productionWorkspaceSchemas = Object.fromEntries(
    Object.entries(productionWorkspaceSchemasAll).filter(([name]) => !DEPRECATED_WORKSPACE_TOOLS.has(name)),
) as typeof productionWorkspaceSchemasAll;
export const productionWorkspaceToolNames = Object.keys(productionWorkspaceSchemas) as Array<keyof typeof productionWorkspaceSchemas>;
const productionWorkspaceDescriptionsAll = {
    production_hash_source: "仅在首次或明确整稿替换、准备提交新的完整 source 对象时计算 canonical sourceHash；同一候选对象复用已算哈希。读取已保存源稿使用返回的 sourceHash；局部修改用 production_edit 的源字段与对应版本台账条目操作，新合同用 edit_director_continuity，由 Backend 重算，不回读整稿逐次哈希。只读，不保存、发布或生成。",
    production_start_shared_review: "启动当前就绪共同资产或完整共同基础的自动审核；沿用生产代理池，不提交图片或视频，不自动重生成。",
    production_get_scene_work: "默认读取场次工作状态、审核输入哈希和媒体计数摘要；传 view='full' 才内联场次源稿与媒体清单。只读，不启动代理或生成。",
    production_start_scene_work: "先用 production_list_scenes 读取场次目录，sceneIds 必须使用其返回的场次实例 id；environmentId/scene_registry id 不是 sceneId。启动选定正式场次的隔离代理制作；generateMedia 显式授权这些场次的媒体生成，false 只制作源稿。默认三代理并行；旧编译阶段已归档，不再派发编译任务。",
    production_resume_scene_work: "核对原工作版本后恢复场次制作；不会重复提交已有媒体任务或自动重做失败目标。",
    production_pause_scene_work: "在当前工作边界暂停场次制作；先用 production_get_scene_work 核对 workId 和状态。暂停不取消已经提交的媒体任务。",
    production_review_scene_work: "审核共同基础或指定场次；inputHash 绑定实际输入，证据与真实媒体由 Backend 核对后保存。",
    production_ensure_canvas: "幂等准备分集固定画布、剧目共享资产画布或制作场次固定画布；不改绑、不提交媒体生成。",
    production_get_canvas_context: "读取画布制作角色、所属剧目/分集/场次与正式 production owner。",
    production_list_scenes: "分页列出剧目的制作场次目录，含环境引用、顺序、制作状态与已绑定画布；默认每页 20 条、最多 100 条。默认只列出已归属分集的场次，includeOrphaned=true 可包含未归属场次；不创建场次或画布。",
    production_sync_scenes: "从指定分集或其固定画布的当前已保存导演源稿，将 script_scenes 场次幂等登记/更新到剧目制作场次目录，并返回稳定 sceneId。先读取当前 revision；不会删除已存在场次、修改剧本文本、准备画布节点、编译或生成媒体。",
    production_get_scene: "读取单个制作场次的身份、环境引用、内容哈希与已绑定画布上下文。",
    production_get_scene_production: "默认读取单场次制作摘要；通过 view、sourceSection 和 targetIds 定向读取源对象或产物；fields 仅用于 source 视图，选择顶层字段并返回部分读取标记。不会读取或修改所属分集制作稿。",
    production_edit_scene_production: "按 expectedRevision 与 operationId 编辑单场次独立制作草稿；编辑仅落到场次制作记录与其固定画布。",
    production_publish_scene_production: "发布单场次的导演制作稿新版本；不提交媒体生成。",
    production_get_scene_readiness: "读取单场次导演工作流就绪状态和当前制作焦点。",
    production_list_scene_versions: "列出单场次历史发布版本。",
    production_get_scene_version: "默认读取场次发布版本摘要；用 view、sourceSection、targetIds、pageSize/cursor、chunkBytes 读取详情。fields 仅在 source 视图配合 sourceSection 定向选择顶层字段。",
    production_restore_scene_production: "将单场次历史版本恢复到草稿；不删除历史或媒体。",
    production_prepare_targets: "先用 production_get / production_get_readiness 读取当前 revision 与可准备目标，再提交该 revision、稳定 operationId 和准确目标 ID（entity:character:<id>、entity:scene:<id>、entity:prop:<id>、scene:<id>、asset:<id>、frame:<id>、segment:<id>）。只准备正式节点并返回布局摘要，不发布或生成；校验失败时按返回的目标级 diagnostics 修正后再提交。",
    production_get_continuity: "只读读取正式连续性检查状态、问题、对象轨迹或单镜状态；列表默认每页 20 条、最多 100 条，用 cursor 续读；不会触发检查或修改制作稿。",
    production_check_continuity: "按正式 owner 和 revision 执行 Acheng 固定 runtime 的连续性检查并持久化回执；仅返回状态、诊断计数和 production_get_continuity 读取入口，不内联完整报告。检查完成不表示 verdict passed，不发布或生成。",
    production_get_shared_assets: "读取同剧目共享素材版本历史；当前共享来源由正式资产计划的源节点指针确定，选择本集节点时直接写入制作稿。",
    production_arrange_scene: "显式整理一个正式剧本场次的已准备分镜节点；不修改镜头/Segment 或其他场次。",
};
export function productionWorkspaceRequest(name: string, raw: unknown) {
    if (!productionWorkspaceToolNames.includes(name as keyof typeof productionWorkspaceSchemas)) return undefined;
    const input = productionWorkspaceSchemas[name as keyof typeof productionWorkspaceSchemas].parse(raw) as Record<string, any>;
    if (name === "production_hash_source") return { method: "POST" as const, path: "/canvas/production/hash", body: { source: input.source } };
    if (name === "production_get_canvas_context") return { method: "GET" as const, path: `/canvas/projects/${encodeURIComponent(input.projectId)}/production-context` };
    if (name === "production_list_scenes") return { method: "GET" as const, path: `/dramas/${encodeURIComponent(input.dramaId)}/scenes?${new URLSearchParams({ ...(input.episodeId ? { episodeId: input.episodeId } : {}), ...(input.includeOrphaned ? { includeOrphaned: "true" } : {}), page: String(input.page), pageSize: String(input.pageSize) })}` };
    if (name === "production_get_scene") return { method: "GET" as const, path: `/drama/scenes/${encodeURIComponent(input.sceneId)}` };
    if (name === "production_sync_scenes") {
        const base = input.kind === "canvas" ? `/canvas/projects/${encodeURIComponent(input.id)}/production` : `/drama/episodes/${encodeURIComponent(input.id)}/production`;
        return { method: "POST" as const, path: `${base}/sync-scenes`, body: { expectedRevision: input.expectedRevision, operationId: input.operationId } };
    }
    if (["production_get_continuity", "production_check_continuity"].includes(name)) {
        const base = input.kind === "canvas" ? `/canvas/projects/${encodeURIComponent(input.id)}/production` : input.kind === "scene" ? `/drama/scenes/${encodeURIComponent(input.id)}/production` : `/drama/episodes/${encodeURIComponent(input.id)}/production`;
        if (name === "production_get_continuity") {
            const { kind: _kind, id: _id, ...query } = input;
            return { method: "GET" as const, path: `${base}/continuity?${new URLSearchParams(Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])))}` };
        }
        const { kind: _kind, id: _id, ...body } = input;
        return { method: "POST" as const, path: `${base}/continuity/check`, body };
    }
    const sceneProductionBase = `/drama/scenes/${encodeURIComponent(input.sceneId)}/production`;
    if (name === "production_get_scene_production") return { method: "GET" as const, path: `${sceneProductionBase}${productionReadQuery(input)}` };
    if (name === "production_edit_scene_production") { const { sceneId: _sceneId, ...body } = input; return { method: "POST" as const, path: `${sceneProductionBase}/ops`, body }; }
    if (name === "production_publish_scene_production") { const { sceneId: _sceneId, ...body } = input; return { method: "POST" as const, path: `${sceneProductionBase}/publish`, body }; }
    if (name === "production_get_scene_readiness") return { method: "GET" as const, path: `${sceneProductionBase}/readiness${input.source ? `?source=${input.source}` : ""}` };
    if (name === "production_list_scene_versions") return { method: "GET" as const, path: `${sceneProductionBase}/versions` };
    if (name === "production_get_scene_version") return { method: "GET" as const, path: `${sceneProductionBase}/versions/${input.version}${productionReadQuery(input)}` };
    if (name === "production_restore_scene_production") { const { sceneId: _sceneId, ...body } = input; return { method: "POST" as const, path: `${sceneProductionBase}/restore`, body }; }
    if (name === "production_ensure_canvas") {
        if (input.kind === "scene") return { method: "POST" as const, path: `/drama/scenes/${encodeURIComponent(input.id)}/canvas/ensure`, body: {} };
        return { method: "POST" as const, path: input.kind === "episode" ? `/drama/episodes/${encodeURIComponent(input.id)}/canvas/ensure` : `/drama/projects/${encodeURIComponent(input.id)}/asset-canvas/ensure`, body: {} };
    }
    const { kind, id: ownerId, ...body } = input;
    // Scene production routes keep reads and edits under the scene owner namespace; media generation remains blocked until its runner is integrated.
    const base = kind === "canvas" ? `/canvas/projects/${encodeURIComponent(ownerId)}/production`
        : kind === "scene" ? `/drama/scenes/${encodeURIComponent(ownerId)}/production`
        : `/drama/episodes/${encodeURIComponent(ownerId)}/production`;
    if (name === "production_start_shared_review") return { method: "POST" as const, path: `${base}/scene-work/shared-review`, body };
    if (name === "production_get_scene_work") return { method: "GET" as const, path: `${base}/scene-work?view=${input.view}` };
    if (name.startsWith("production_") && name.endsWith("scene_work")) {
        const action = name.replace("production_", "").replace("_scene_work", "");
        return { method: "POST" as const, path: `${base}/scene-work/${action}`, body };
    }
    if (name === "production_get_shared_assets") return { method: "GET" as const, path: `${base}/shared-assets` };
    const suffix = name === "production_arrange_scene" ? "arrange-scene" : "prepare-targets";
    return { method: "POST" as const, path: `${base}/${suffix}`, body };
}

export const productionWorkspaceDescriptions = Object.fromEntries(
    Object.entries(productionWorkspaceDescriptionsAll).filter(([name]) => !DEPRECATED_WORKSPACE_TOOLS.has(name)),
) as typeof productionWorkspaceDescriptionsAll;