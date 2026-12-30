import { z } from "zod";
import { readEpisodeStoryBeats } from "./episode-story-beats.js";
import { productionNumbering } from "./production-numbering.js";
import { productionSourceFieldsSchema, projectProductionSourceFields, validateProductionSourceFields } from "./production-source-fields.js";

// v2 源稿的 Shot/Segment 只存在于 source.shots / source.segments（见下方运行时守卫），
// 因此不再把 production_shots / clip_groups 暴露成可读段：声明可选的段必须在 v2 上真能读到。
export const productionSourceSectionSchema = z.enum(["context", "script", "story_beats", "keyframes", "keyframe_reviews", "settings", "asset_plan", "asset_cards", "shots", "segments", "script_scenes", "character_registry", "scene_registry", "subject_registry", "utterances", "ledger.facts", "ledger.timelines", "ledger.initial", "ledger.events", "ledger.requirements", "ledger.coverage"]);
export const productionReadSchema = z.object({
    view: z.enum(["summary", "numbering", "checkout", "source", "artifacts", "artifact_index", "full", "subject_workbench", "shot_workbench", "clip_workbench"]).default("summary"),
    snapshot: z.enum(["draft", "published"]).default("draft"),
    targetIds: z.array(z.string().min(1)).optional(),
    targetName: z.string().trim().min(1).optional().describe("按显示名称定位单个工作台目标；仅在 subject/shot/clip_workbench 可用，歧义时要求改用稳定 ID"),
    clipNumber: z.coerce.number().int().positive().optional(),
    shotNumber: z.coerce.number().int().positive().optional(),
    shotInClip: z.coerce.number().int().positive().optional(),
    sourceSection: productionSourceSectionSchema.optional(),
    sourceSections: z.array(productionSourceSectionSchema).min(1).max(8).optional()
        .describe("一次读取多个完整源稿段（如 shots、segments、script_scenes、settings），替代同一秒内多次单段调用；与 sourceSection 二选一，体积受 fields 约束，需要分块时退回单段"),
    fields: z.preprocess(value => { if (typeof value !== "string") return value; try { return JSON.parse(value); } catch { return value; } }, productionSourceFieldsSchema),
    pageSize: z.coerce.number().int().positive().optional(),
    cursor: z.string().optional(),
    chunkBytes: z.coerce.number().int().positive().optional(),
    // 生成回执（clipRefreshes）单条可达数百字节、整包几十 KB，读摘要时通常是噪音。
    // 默认保持既有行为（附带），调用方显式传 false 才剔除；MCP 读工具默认 false，网页默认不变。
    // 查询串里布尔值永远是字符串（includeRefreshes=false），必须先归一成布尔再交给路由校验，
    // 否则后端 zod 会以 invalid_type 400 拒掉整次读取。
    includeRefreshes: z.preprocess((value) => value === "true" || value === "1" ? true : value === "false" || value === "0" ? false : value, z.boolean().optional()),
    includeContext: z.preprocess(value => value === "true" ? true : value === "false" ? false : value, z.boolean().optional()),
    includeRuntime: z.preprocess(value => value === "true" ? true : value === "false" ? false : value, z.boolean().optional()),
    ifRevision: z.coerce.number().int().nonnegative().optional().describe("仅当已完整持有同一对象、snapshot、view 和筛选范围的数据时传其读取 revision；相同则返回 unchanged 短确认。分页续读 cursor 不使用此参数。写回执 revision 不能替代已读内容的版本。"),
});
export function productionReadQuery(raw: unknown) {
    const input = productionReadSchema.parse(raw);
    validateProductionSourceFields(input);
    // 单段与多段二选一；两个都不给会退回整份源稿，MCP 读取边界直接拒绝。
    if (input.view === "source" && !input.sourceSection && !input.sourceSections?.length) throw new Error("SOURCE_SECTION_REQUIRED: 必须指定 sourceSection 或 sourceSections；不接受整份源稿读取");
    const query = new URLSearchParams({ view: input.view, snapshot: input.snapshot });
    if (input.targetIds) query.set("targetIds", input.targetIds.join(","));
    if (input.fields) query.set("fields", JSON.stringify(input.fields));
    for (const key of ["sourceSection", "pageSize", "cursor", "chunkBytes", "includeContext", "includeRuntime", "ifRevision", "targetName", "clipNumber", "shotNumber", "shotInClip", "includeRefreshes"] as const) if (input[key] !== undefined) query.set(key, String(input[key]));
    if (input.sourceSections) query.set("sourceSections", input.sourceSections.join(","));
    return `?${query}`;
}

/** MCP reads select one complete payload instead of repeating source/prompts/history. */
export function projectProductionRead(production: any, raw: unknown = {}, digest?: (value: string) => string, fullValue: unknown = production, artifactStaleReason?: (artifact: any) => string | undefined) {
    const input = productionReadSchema.parse(raw);
    validateProductionSourceFields(input);
    const fieldsReceipt = input.fields ? { sourceFields: input.fields, partialSource: true } : {};
    const header = { episodeId: production.episodeId, ...(production.sceneId ? { sceneId: production.sceneId } : {}), ...(production.projectId ? { projectId: production.projectId } : {}), revision: production.revision, publishedVersion: production.publishedVersion, updatedAt: production.updatedAt,
        ...(Object.hasOwn(production, "canvasId") ? { canvasId: production.canvasId, canvasRevision: production.canvasRevision } : {}),
        ...(production.storageFormat === "v2-projection-migration-required" ? { storageFormat: production.storageFormat } : {}),
        ...(production.publishedFormatStatus ? { publishedFormatStatus: production.publishedFormatStatus } : {}) };
    const selected = production[input.snapshot];
    if (input.snapshot === "published" && selected?.director && !subjectPromptV2(selected.director.source)) throw new Error("UNSUPPORTED_PRODUCTION_FORMAT: 历史发布稿是旧版 Director 格式，只能通过维护命令检查；当前 v2 草稿仍可继续编辑。");
    const d = selected?.director;
    const numbering = productionNumbering(d?.source || {});
    const selection = JSON.stringify({ owner: production.episodeId, snapshot: input.snapshot, revision: production.revision, versionHash: production.versionHash, workbenchVersion: production.workbenchVersion, sourceHash: d?.sourceHash, view: input.view, targetIds: input.targetIds, targetName: input.targetName, clipNumber: input.clipNumber, shotNumber: input.shotNumber, shotInClip: input.shotInClip, pageSize: input.pageSize, section: input.sourceSection, sections: input.sourceSections, chunkBytes: input.chunkBytes, ...(input.fields ? { fields: input.fields } : {}), includeContext: input.includeContext, includeRuntime: input.includeRuntime });
    let offset = 0;
    // 多段读取没有游标语义；在解码旧游标之前就明确拒绝，避免报成 INVALID_CURSOR 误导调用方。
    if (input.cursor && input.sourceSections?.length) throw new Error("SOURCE_SECTIONS_CURSOR: 多段读取不支持续页；需要分页请退回单段 sourceSection + pageSize");
    if (input.cursor) {
        let cursor: any;
        try { cursor = JSON.parse(decodeURIComponent(input.cursor)); } catch { throw new Error("INVALID_CURSOR"); }
        if (cursor.selection !== selection) throw Object.assign(new Error("READ_CURSOR_EXPIRED: 读取范围或版本已变化；丢弃此前该范围的页或分块，从第一页重新读取。"), {
            code: "READ_CURSOR_EXPIRED", details: { currentRevision: production.revision },
        });
        offset = z.number().int().nonnegative().parse(cursor.offset);
    }
    // 续页仍须返回未读部分；不能让条件读取把同版本的下一页吞掉。
    if (!["clip_workbench", "shot_workbench", "subject_workbench"].includes(input.view) && !input.cursor && input.ifRevision !== undefined && input.ifRevision === production.revision) {
        return { ...header, ...fieldsReceipt, snapshot: input.snapshot, view: input.view, sourceHash: d?.sourceHash, unchanged: true };
    }
    if (input.view === "full" && !input.chunkBytes) return withoutDirectorProjection(fullValue);
    const next = (index: number) => encodeURIComponent(JSON.stringify({ selection, offset: index }));
    const paginate = (items: any[]) => {
        if (input.cursor && !input.pageSize && !input.chunkBytes) throw new Error("游标读取必须携带 pageSize 或 chunkBytes");
        const end = input.pageSize ? offset + input.pageSize : items.length;
        return { items: items.slice(offset, end), total: items.length, nextCursor: end < items.length ? next(end) : null };
    };
    const chunk = (value: string) => {
        if (!digest) throw new Error("分块读取需要 Backend 完整性摘要");
        const bytes = new TextEncoder().encode(value);
        if (offset > bytes.length || offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) throw new Error("INVALID_CURSOR: 非 UTF-8 边界");
        let end = Math.min(bytes.length, offset + input.chunkBytes!);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        if (end === offset && offset < bytes.length) throw new Error("CHUNK_TOO_SMALL: chunkBytes 无法容纳下一个字符");
        return { sha256: digest(value), bytes: bytes.length, offset, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(offset, end)), nextCursor: end < bytes.length ? next(end) : null };
    };
    if (input.view === "full") return { ...header, snapshot: input.snapshot, chunk: chunk(JSON.stringify(withoutDirectorProjection(fullValue))) };
    if (input.view === "numbering") {
        const clips = numbering.clips.filter(clip => !input.targetIds || input.targetIds.includes(clip.segmentId));
        return { ...header, view: "numbering", snapshot: input.snapshot, sourceHash: d?.sourceHash, numbering: paginate(clips),
            numberingBasis: "source_order_1_based" };
    }
    if (["clip_workbench", "shot_workbench", "subject_workbench"].includes(input.view)) {
        if (input.targetIds?.length !== 1) throw new Error("CLIP_WORKBENCH_TARGET: select exactly one Segment");
        const workbench = input.view === "subject_workbench" ? production.subjectWorkbench
            : input.view === "shot_workbench" ? production.shotWorkbench : production.clipWorkbench;
        if (!workbench) throw new Error("CLIP_WORKBENCH_UNAVAILABLE: use the live production read endpoint");
        const selectedWorkbench = input.view === "subject_workbench" || (input.includeContext && input.includeRuntime)
            ? workbench
            : Object.fromEntries(Object.entries(workbench).filter(([key]) => {
                if (key === "context") return input.includeContext === true;
                if (key === "runtime") return input.includeRuntime === true;
                return true;
            }));
        const target = input.targetIds[0];
        const targetNumbering = input.view === "clip_workbench" ? numbering.clips.find(clip => clip.segmentId === target)
            : input.view === "shot_workbench" ? numbering.shots.find(shot => shot.shotId === target) : undefined;
        return { ...header, snapshot: input.snapshot, sourceHash: d?.sourceHash, workbenchVersion: production.workbenchVersion,
            ...(targetNumbering ? { numbering: targetNumbering } : {}),
            ...(input.chunkBytes ? { chunk: chunk(JSON.stringify(selectedWorkbench)) } : { workbench: selectedWorkbench }) };
    }
    if (input.view === "source") {
        const sections = input.sourceSections?.length ? [...new Set(input.sourceSections)] : undefined;
        if (sections && input.sourceSection) throw new Error("SOURCE_SECTIONS_CONFLICT: sourceSection 与 sourceSections 只能选一个");
        if (sections && input.chunkBytes) throw new Error("SOURCE_SECTIONS_CHUNK: 多段读取不支持分块；需要分块时对单段使用 sourceSection + chunkBytes");
        if (sections && input.cursor) throw new Error("SOURCE_SECTIONS_CURSOR: 多段读取不支持续页；需要分页请退回单段 sourceSection + pageSize");
        if (input.targetIds && !input.sourceSection && !sections) throw new Error("定向源稿读取必须指定 sourceSection 或 sourceSections");
        const source = d?.source || null;
        const sourceContext = () => {
            const context = Object.fromEntries(Object.entries(source || {}).filter(([key]) =>
                !["asset_plan", "asset_cards", "shots", "segments", "script_scenes", "character_registry", "scene_registry", "subject_registry", "utterances", "ledger"].includes(key)));
            if (!selected?.storyBeats) return context;
            for (const key of ["opening_hook", "lead_hook", "ending_hook", "suspense"]) delete context[key];
            return { ...context, ...readEpisodeStoryBeats(selected) };
        };
        // 枚举已不再暴露 production_shots / clip_groups；这里保留对旧调用方（绕过 zod 直传字符串）的守卫。
        const legacyShotSection = String(input.sourceSection ?? "");
        if (subjectPromptV2(source) && (legacyShotSection === "production_shots" || legacyShotSection === "clip_groups")) throw new Error("UNSUPPORTED_PRODUCTION_FORMAT: Acheng v2 的 Shot/Segment 只能从 source.shots/source.segments 读取");
        const rootSections: Record<string, unknown> = { story_beats: readEpisodeStoryBeats(selected), script: subjectPromptV2(source) ? source.script_scenes : selected?.scenes,
            production_shots: selected?.shots, clip_groups: selected?.clipGroups, keyframes: selected?.keyframes, keyframe_reviews: selected?.keyframeReviews, settings: selected?.settings };
        // 多段合并读取：同一秒内 15–20 个并发读往往只是同一份源稿的不同 section，
        // 一次返回多段可把 4 次往返压成 1 次。单段路径保持完全兼容。
        if (sections) {
            const pick = (name: string) => {
                if (subjectPromptV2(source) && (name === "production_shots" || name === "clip_groups")) throw new Error("UNSUPPORTED_PRODUCTION_FORMAT: Acheng v2 的 Shot/Segment 只能从 source.shots/source.segments 读取");
                return name === "context"
                    ? sourceContext()
                    : Object.hasOwn(rootSections, name) ? rootSections[name] : name.startsWith("ledger.") ? source?.ledger?.[name.split(".")[1]] : source?.[name];
            };
            const filteredFor = (value: unknown) => Array.isArray(value) && input.targetIds
                ? value.filter((item: any) => input.targetIds!.includes(String(item.id || item.asset_id || item.shot_id || item.segment_id || item.fact_id)))
                : value;
            const sources: Record<string, unknown> = {};
            const missingFields: Array<{ section: string; fields: string[] }> = [];
            const counts: Record<string, number | null> = {};
            for (const name of sections) {
                const value = filteredFor(pick(name));
                counts[name] = Array.isArray(value) ? value.length : value && typeof value === "object" ? Object.keys(value).length : null;
                if (input.fields) {
                    const projected = projectProductionSourceFields(value, input.fields);
                    sources[name] = projected.value;
                    if (projected.missingFields.length) missingFields.push({ section: name, fields: [...new Set(projected.missingFields.flatMap(item => item.fields))] });
                } else sources[name] = value;
            }
            return { ...header, ...fieldsReceipt, snapshot: input.snapshot, engine: d?.engine, sourceValidator: d?.sourceValidator, sourceHash: d?.sourceHash,
                sourceSections: sections, sources, counts,
                ...(missingFields.length ? { missingFields } : {}),
                bytes: new TextEncoder().encode(JSON.stringify(sources)).length,
                ...(input.targetIds ? { targetIds: input.targetIds } : {}) };
        }
        const section = input.sourceSection === "context" ? sourceContext() : input.sourceSection && Object.hasOwn(rootSections, input.sourceSection) ? rootSections[input.sourceSection] : input.sourceSection?.startsWith("ledger.") ? source?.ledger?.[input.sourceSection.split(".")[1]] : input.sourceSection ? source?.[input.sourceSection] : source;
        const filtered = Array.isArray(section) && input.targetIds ? section.filter((item: any) => input.targetIds!.includes(String(item.id || item.asset_id || item.shot_id || item.segment_id || item.fact_id))) : section;
        const page = Array.isArray(filtered) && input.pageSize ? paginate(filtered) : undefined;
        const visibleShots = input.sourceSection === "shots" && subjectPromptV2(source)
            ? (page?.items || (Array.isArray(filtered) ? filtered : [])) : [];
        const targetClipMappings = visibleShots.map((shot: any) => ({ shotId: String(shot.id), segmentIds: (source?.segments || []).filter((segment: any) => Array.isArray(segment.shot_ids) && segment.shot_ids.map(String).includes(String(shot.id))).map((segment: any) => String(segment.id)) }));
        const mappingReceipt = input.sourceSection === "shots" && subjectPromptV2(source) ? { targetClipMappings } : {};
        if (input.chunkBytes) {
            const value = Array.isArray(filtered) ? (filtered.length === 1 ? filtered[0] : undefined) : filtered;
            if (value === undefined) throw new Error("分块读取必须选定一个源稿对象");
            if (input.fields) {
                const projected = projectProductionSourceFields(value, input.fields);
                return { ...header, ...fieldsReceipt, snapshot: input.snapshot, sourceHash: d?.sourceHash, ...mappingReceipt, missingFields: projected.missingFields, chunk: chunk(JSON.stringify(projected.value)) };
            }
            return { ...header, snapshot: input.snapshot, sourceHash: d?.sourceHash, ...mappingReceipt, chunk: chunk(JSON.stringify(value)) };
        }
        if (input.fields) {
            const projected = projectProductionSourceFields(page ? page.items : filtered, input.fields, offset);
            return { ...header, ...fieldsReceipt, snapshot: input.snapshot, sourceHash: d?.sourceHash, ...mappingReceipt,
                missingFields: projected.missingFields, source: page ? { ...page, items: projected.value } : projected.value };
        }
        return { ...header, snapshot: input.snapshot, engine: d?.engine, sourceValidator: d?.sourceValidator, sourceHash: d?.sourceHash,
            ...(input.sourceSection === "context" ? { omittedSourceSections: ["script", "production_shots", "clip_groups", "keyframes", "keyframe_reviews", "settings", "asset_plan", "asset_cards", "shots", "segments", "script_scenes", "character_registry", "scene_registry", "subject_registry", "utterances", "ledger"], ledgerSummary: source?.ledger ? { contractVersion: source.ledger.contract_version, counts: Object.fromEntries(["facts", "timelines", "initial", "events", "requirements", "coverage"].map(key => [key, Array.isArray(source.ledger[key]) ? source.ledger[key].length : 0])) } : null } : {}),
            ...mappingReceipt, source: page || filtered };
    }
    if (input.view === "artifacts" || input.view === "artifact_index") {
        const selectedArtifacts = (d?.artifacts || []).filter((a: any) => !input.targetIds || input.targetIds.includes(a.targetId));
        if (input.chunkBytes) {
            if (input.view !== "artifacts" || selectedArtifacts.length !== 1) throw new Error("分块读取必须选定一个产物");
            return { ...header, snapshot: input.snapshot, targetId: selectedArtifacts[0].targetId, chunk: chunk(selectedArtifacts[0].prompt) };
        }
        const artifacts = input.view === "artifact_index" ? selectedArtifacts.map((artifact: any) => {
            const { prompt, references = [], ...a } = artifact;
            const staleReason = a.status === "stale" ? artifactStaleReason?.(artifact) || "marked_stale" : undefined;
            return {
                id: a.id, targetId: a.targetId, kind: a.kind, status: a.status, sha256: a.sha256, sourceHash: a.sourceHash,
                promptBytes: new TextEncoder().encode(typeof prompt === "string" ? prompt : "").length, referenceCount: references.length,
                ...(staleReason !== undefined ? { staleReason: staleReason.length > 240 ? `${staleReason.slice(0, 239)}…` : staleReason, ...(staleReason.length > 240 ? { staleReasonTruncated: true } : {}) } : {}),
            };
        }) : selectedArtifacts;
        return { ...header, snapshot: input.snapshot, sourceHash: d?.sourceHash, ...(input.pageSize ? { artifacts: paginate(artifacts) } : { artifacts }) };
    }
    const summarize = (data: any) => data ? {
        director: data.director ? { engine: data.director.engine, sourceValidator: data.director.sourceValidator, sourceHash: data.director.sourceHash,
            executionAuthorized: data.director.executionAuthorized,
            modules: Object.fromEntries(Object.entries(data.director.modules || {}).map(([key, value]) => [key, pick(value, ["status"])])),
            workflow: { ...pick(data.director.workflow, ["contentDeliveryMode", "mediaProductionMode", "agentThreadId"]), currentWork: pick(data.director.workflow?.currentWork, ["workId", "module", "action", "inputRevision", "runId", "taskId", "status", "targetId", "targetKind"]) },
            counts: { modules: count(data.director.modules), assets: count(data.director.assets), artifacts: count(data.director.artifacts), unresolved: count(data.director.unresolved) },
            source: pick(data.director.source, ["production_total_duration", "fps_num", "fps_den"]),
        } : null,
        counts: data.director && subjectPromptV2(data.director.source)
            ? { scenes: count(data.director.source.script_scenes), shots: count(data.director.source.shots), clipGroups: count(data.director.source.segments), keyframes: count(data.keyframes), keyframeReviews: count(data.keyframeReviews) }
            : { scenes: count(data.scenes), shots: count(data.shots), clipGroups: count(data.clipGroups), keyframes: count(data.keyframes), keyframeReviews: count(data.keyframeReviews) },
    } : null;
    const owner = production.sceneId ? { tool: "production_get_scene_production", input: { sceneId: production.sceneId } }
        : production.projectId ? { tool: "production_get_artifact_index", input: { kind: "canvas", id: production.projectId } } : { tool: "production_get_artifact_index", input: { kind: "episode", id: production.episodeId } };
    return { ...header, view: "summary", snapshot: input.snapshot, [input.snapshot]: summarize(selected),
        omitted: ["source", "artifacts", "references", "scenes", "shots", "clipGroups", "keyframes", "keyframeReviews", "settings"],
        nextRead: { tool: owner.tool, input: { ...owner.input, snapshot: input.snapshot, pageSize: 50, ...(input.targetIds ? { targetIds: input.targetIds } : {}) } },
        readOptions: production.sceneId ? { tool: "production_get_scene_production", selectors: ["sourceSection", "targetIds", "pageSize", "cursor", "chunkBytes"] }
            : { tools: ["production_get_source", "production_get_artifact_index", "production_get_artifact", "production_get_workbench"] } };
}

function count(value: any): number { return Array.isArray(value) ? value.length : value && typeof value === "object" ? Object.keys(value).length : 0; }
function subjectPromptV2(source: any) { return source?.version === 2 && source?.prompt_assembly?.version === 2 && source?.ledger?.contract_version === 2; }
function withoutDirectorProjection(value: any): any {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const result = { ...value };
    if (result.director && subjectPromptV2(result.director.source)) {
        delete result.scenes;
        delete result.shots;
        delete result.clipGroups;
    }
    for (const key of ["draft", "published"]) {
        const snapshot = result[key];
        if (!snapshot?.director || !subjectPromptV2(snapshot.director.source)) continue;
        const canonical = { ...snapshot };
        delete canonical.scenes;
        delete canonical.shots;
        delete canonical.clipGroups;
        result[key] = canonical;
    }
    if (result.draft?.director && subjectPromptV2(result.draft.director.source) && result.published?.director && !subjectPromptV2(result.published.director.source)) {
        result.published = null;
        result.publishedFormatStatus = "legacy-maintenance-required";
    }
    return result;
}
function pick(value: any, keys: string[]): Record<string, unknown> {
    return Object.fromEntries(keys.filter(key => ["string", "number", "boolean"].includes(typeof value?.[key])).map(key => [key, value[key]]));
}

/** Project the frozen version itself: live draft revisions never enter its cursor identity. */
export function projectProductionVersion(owner: { episodeId: string; projectId?: string; sceneId?: string }, version: any, raw: unknown, digest: (value: string) => string) {
    const snapshot = version.snapshot;
    const versionHash = digest(JSON.stringify(snapshot));
    const input = productionReadSchema.parse(raw);
    const projected = projectProductionRead({ ...owner, revision: version.version, publishedVersion: version.version, updatedAt: version.createdAt,
        versionHash, draft: snapshot, published: snapshot }, input, digest, snapshot);
    if (input.view === "summary") {
        const summary = projected as any;
        summary.nextRead = { tool: owner.sceneId ? "production_get_scene_version" : "production_get_version_artifact_index",
            input: { ...(owner.sceneId ? { sceneId: owner.sceneId } : { kind: owner.projectId ? "canvas" : "episode", id: owner.projectId || owner.episodeId }), version: version.version, pageSize: 50 } };
    }
    return { ...pick(version, ["version", "stage", "createdAt"]), ...owner, sha256: versionHash,
        ...(input.view === "full" && !input.chunkBytes ? { impact: version.impact } : {}), snapshot: projected };
}

/** Only scalar identities and counts cross the MCP write boundary. Never spread backend payloads. */
export function productionWriteReceipt(result: any, context: { tool?: string; input?: Record<string, any> } = {}) {
    if (context.tool === "production_hash_source") return result;
    // Non-production endpoints (continuity checks, adoption retries) own their separate receipts.
    if (!result.production && !result.project) return result;
    const input = context.input || {};
    const p = result.production || {};
    const layout = result.layoutReceipt || p.layoutReceipt || {};
    const syncReceipt = p.syncReceipt || result.syncReceipt;
    const sync = Array.isArray(p.referenceSync) ? p.referenceSync : [];
    const clipRefreshJobs = Array.isArray(p.clipRefreshes) ? p.clipRefreshes : p.clipRefresh ? [p.clipRefresh] : [];
    const utteranceWriteChecks = (Array.isArray(input.ops) ? input.ops : []).flatMap((operation: any) => operation?.type === "set_director_shot_utterances"
        ? (Array.isArray(operation.utterances) ? operation.utterances : []).flatMap((utterance: any) => {
            if (!utterance?.utteranceId || !Object.hasOwn(utterance, "delivery")) return [];
            const saved = (Array.isArray(p.draft?.director?.source?.utterances) ? p.draft.director.source.utterances : [])
                .find((row: any) => String(row.id || "") === String(utterance.utteranceId));
            return [{ path: `utterances.${utterance.utteranceId}.delivery`, status: saved && saved.delivery === utterance.delivery ? "verified" : "mismatch" }];
        })
        : []);
    const clipRefreshes = clipRefreshJobs.map((job: any) => ({
        operationId: job.operationId, status: job.status, segmentId: job.segmentId, savedRevision: job.savedRevision,
        compilationOperationId: job.compilationOperationId, selectedTargets: job.selectedTargets, affectedTargets: job.affectedTargets,
        blockingDiagnostic: job.blockingDiagnostic, applicationRevision: job.application?.revision,
        referenceSync: Array.isArray(job.application?.referenceSync) ? job.application.referenceSync.map((item: any) => ({ targetId: item.targetId, status: item.status, diagnostics: item.diagnostics })) : [],
        mediaSubmitted: false,
    }));
    const sceneBatch = p.sceneBatchReceipt || result.sceneBatchReceipt;
    const sceneBatchReceipt = sceneBatch && sceneBatch.sourceSaved === true && sceneBatch.projectionVerified === true && sceneBatch.mediaSubmitted === false
        ? { ...pick(sceneBatch, ["sourceSaved","projectionVerified","mediaSubmitted","matched","changed","revalidated","needsAuthorReview"]),
            clips: Array.isArray(sceneBatch.clips) ? sceneBatch.clips.map((row:any)=>pick(row, ["targetId","shotIds","assetId","pictureBindingId","storageKey","sha256","promptReviewRequired","promptValidation","selectedMediaRetained"])) : [] }
        : undefined;
    const clipRefreshSummary = clipRefreshes.length ? {
        sourceSaved: true, targetCount: clipRefreshes.length, targetIds: clipRefreshes.map((job: any) => job.segmentId),
        ready: clipRefreshes.filter((job: any) => job.status === "succeeded").length,
        running: clipRefreshes.filter((job: any) => ["queued", "checking", "compiling", "applying"].includes(job.status)).length,
        blocked: clipRefreshes.filter((job: any) => job.status === "blocked").length,
        failed: clipRefreshes.filter((job: any) => ["failed", "interrupted"].includes(job.status)).length,
        mediaSubmitted: false,
    } : undefined;
    const syncIssues = sync.flatMap((item: any) => {
        const diagnostics = Array.isArray(item.diagnostics) ? item.diagnostics : [];
        const relevant = item.status === "blocked" ? diagnostics : diagnostics.filter((diagnostic: any) => String(diagnostic.code || "").includes("CONFLICT"));
        if (item.status !== "blocked" && !relevant.length) return [];
        return [{ targetId: item.targetId, status: item.status, diagnostics: relevant.slice(0, 1).map((diagnostic: any) => ({
            code: String(diagnostic.code || "UNKNOWN"), message: String(diagnostic.message || ""),
        })) }];
    });
    const diagnosticCodes = [...new Set([...sync.flatMap((item: any) => item.diagnostics || []), ...(layout.diagnostics || [])].map((item: any) => String(item.code || "UNKNOWN")))];
    const ownerId = input.id || input.projectId || input.sceneId || input.episodeId || p.episodeId;
    const kind = input.kind || (input.sceneId && !input.episodeId && !input.projectId ? "scene" : input.projectId || context.tool?.startsWith("canvas_") ? "canvas" : "episode");
    const tool = kind === "scene" ? "production_get_scene_production" : "production_get";
    const readInput = kind === "scene" ? { sceneId: ownerId, view: "summary" } : { kind, id: ownerId };
    const identityTargets = input.ops?.length === 1 && input.ops[0]?.type === "apply_director_identity_picture_suggestions"
        && Array.isArray(input.ops[0].suggestions)
        ? [...new Set(input.ops[0].suggestions.flatMap((suggestion: { segmentId?: string }) =>
            typeof suggestion.segmentId === "string" ? [`segment:${suggestion.segmentId}`] : []))] : [];

    return { ...pick(result, ["ok", "replayed", "mediaSubmitted", "mediaAuthorized", "operationId", "workId", "runId", "status", "updated", "created", "reused", "skipped"]),
        // 目标集身份回显：写回执必须能当场看出改的是哪部剧的第几集，避免错集编辑被当成正确目标继续处理。
        ...(result.targetIdentity ? { targetIdentity: result.targetIdentity } : {}),
        // 写入自带的非阻塞诊断（编号、绑定、时长、对白容量）：改完即可判断是否还需单独检查。
        ...(Array.isArray(result.writeDiagnostics) && result.writeDiagnostics.length ? { writeDiagnostics: result.writeDiagnostics, writeDiagnosticCount: Number(result.writeDiagnosticCount || result.writeDiagnostics.length) } : {}),
        ...(clipRefreshes.length ? { sourceSaved: true, clipRefreshes, ...(clipRefreshes.length === 1 ? { clipRefresh: clipRefreshes[0] } : {}), mediaSubmitted: false } : {}),
        ...(clipRefreshSummary ? { clipRefreshSummary } : {}),
        ...(sceneBatchReceipt ? { sceneBatchReceipt, sourceSaved: true, projectionVerified: true, mediaSubmitted: false } : {}),
        ...pick(input, ["operationId", "sceneId", "projectId", "episodeId"]),
        ...(p.targetIdentity ? { targetIdentity: pick(p.targetIdentity, ["kind", "id", "episodeId", "dramaId", "dramaName", "episodeNumber", "episodeTitle", "revision"]) } : {}),
        production: { ...pick(p, ["episodeId", "revision", "publishedVersion", "updatedAt", "replayed"]), sourceHash: p.draft?.director?.sourceHash, engine: p.draft?.director?.engine, sourceValidator: p.draft?.director?.sourceValidator },
        ...(utteranceWriteChecks.length ? { writeVerification: { status: utteranceWriteChecks.every((item: any) => item.status === "verified") ? "verified" : "mismatch", fields: utteranceWriteChecks } } : {}),
        ...(result.canvas ? { canvas: { ...pick(result.canvas, ["id", "projectId", "revision"]), nodeCount: count(result.canvas.nodes), connectionCount: count(result.canvas.connections) } } : {}),
        ...(result.project ? { project: { ...pick(result.project, ["id", "revision", "title"]), nodeCount: count(result.project.nodes), connectionCount: count(result.project.connections) }, context: pick(result.context, ["role", "canvasId", "episodeId", "dramaId", "sceneId", "sharedAssetCanvasId"]) } : {}),
        ...(result.sharedReview ? { sharedReview: { ...pick(result.sharedReview, ["inputHash"]), mediaCount: count(result.sharedReview.media) } } : {}),
        ...(result.layoutReceipt || p.layoutReceipt ? { layoutReceipt: { ...pick(layout, ["planHash", "algorithmVersion", "canvasRevision"]), created: count(layout.created), reused: count(layout.reused), diagnostics: count(layout.diagnostics), ...(Array.isArray(layout.clips) ? { clipCount: layout.clips.length, clips: layout.clips.slice(0, 20) } : {}) } } : {}),
        counts: { created: count(layout.created), reused: count(layout.reused), ready: sync.filter((item: any) => item.status === "ready").length,
            updated: syncReceipt?.updated ?? (typeof result.updated === "number" ? result.updated : sync.filter((item: any) => item.status === "updated").length),
            skipped: syncReceipt?.skipped ?? (typeof result.skipped === "number" ? result.skipped : sync.filter((item: any) => item.status === "unchanged" || item.status === "skipped").length),
            ...(syncReceipt ? pick(syncReceipt, ["bound", "reordered"]) : {}),
            blocked: sync.filter((item: any) => item.status === "blocked").length,
            conflicts: sync.filter((item: any) => (item.diagnostics || []).some((d: any) => String(d.code).includes("CONFLICT"))).length, referenceSync: sync.length },
        ...(syncIssues.length ? { syncIssues } : {}),
        warnings: { count: sync.reduce((n: number, item: any) => n + count(item.diagnostics), 0) + count(layout.diagnostics), codes: diagnosticCodes },
        ...(["production_edit", "production_publish", "production_restore", "production_sync_clips", "production_write_storyboard"].includes(context.tool || "") ? { readPolicy: { nextReadRequired: false, guidance: "成功回执已给出 revision/sourceHash；复用已知输入。仅缺少任务所需字段或遇到冲突时定向读取，不整稿回读或对已保存源稿重复计算哈希。" } } : {}),
        ...(ownerId && identityTargets.length ? { nextRead: { tool: "production_get_readiness", input: { kind, id: ownerId, view: "targets", targetIds: identityTargets } } }
            : result.project ? { nextRead: { tool: "production_get_canvas_context", input: { projectId: result.project.id } } } : ownerId ? { nextRead: { tool: context.tool?.includes("scene_work") || context.tool === "production_start_shared_review" ? "production_get_scene_work" : tool,
            input: context.tool?.includes("scene_work") || context.tool === "production_start_shared_review" ? { kind, id: ownerId } : readInput } } : {}) };
}
