import { cleanWrittenPrompt, formalClipScheduleIssue, projectWriterDialogue, renderWriterClipSchedule, validateH3SixSectionPrompt, writerSpeechIssue } from "@basketikun/canvas-agent/drama/segment-writer";
import { segmentExecutionTargets } from "./drama/segment-execution.js";
import { readRawProject, readStoredProjectRows, rawProjectFromStoredRows, createStoredProject, writeStoredProjectDelta, readProjectHeader, readOrderedNodes, readOrderedConnections, withProjectRead } from "./stores/canvas-project-storage.js";
import { SHARED_PROJECTION_OUTBOX_DDL } from "./canvas/shared-projection-outbox-schema.js";
import { isSharedKind, resolveExactSharedIdentity } from "./drama/shared-identity.js";
import { SHARED_IDENTITY_DDL } from "./drama/shared-identity-schema.js";
import { CURRENT_DATABASE_SCHEMA, DRAMA_PIPELINE_DDL, DRAMA_OPERATION_RECEIPTS_DDL, DRAMA_EPISODE_PLANNING_DDL, CLIP_VIDEO_VERSIONS_DDL, EPISODE_STRUCTURE_DDL, H3_TAIL_FRAME_DDL, DIRECTOR_SOURCE_MIGRATIONS_DDL, FOLDER_ADMISSION_DDL } from "./database-schema.js";
import { migrateStorageFormat } from "./storage-format-migration.js";
import { backfillSegmentPromptStates } from "./segment-prompt-states.js";
import { markSegmentInputChanged, markSegmentPromptRequested, completeAuthorizedPromptWrite, completeSegmentPromptWrite, promptStatusAfterInputChange, segmentPromptTaskText, uncommittedSegmentPromptError } from "./segment-prompt-events.js";
import { productionNumbering } from "@basketikun/canvas-agent/drama/production-contract";
import type { EpisodeProductionSignals } from "@basketikun/canvas-agent/drama/stage-contract";
import { syncEntityNodeEdits, syncH3SceneImageReferences, normalizeEntityNodeOperation } from "./drama/entity-nodes.js";
import { resolveSharedAssetNode, type AssetNode } from "@basketikun/canvas-agent/shared-asset-reference";
import { effectiveTargetInput, inputHash, ordinaryH3ControlHash } from "./drama/canvas-inputs.js";
import { applyStoryboardTracks, derivedStoryboardTracks, productionDraftForCanvas, splitStoryboardTracks } from "./drama/storyboard-track.js";
import { h3Defaults } from "./canvas/h3-run-input.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { SqliteMediaCatalog } from "./stores/sqlite-media-catalog.js";
import { SqliteGenerationHistory } from "./stores/sqlite-generation-history.js";
import { SqliteMcpObservability } from "./stores/sqlite-mcp-observability.js";
import { parseJsonObject, parseJsonArray } from "./stores/sqlite-json-rows.js";
import { decodeStoredJson, encodeStoredJson, encodeStoredJsonText, storedJsonText, type StoredJson } from "./json-storage.js";
import { analyzeNovelChapters, MAX_CHAPTER_CHARS } from "@basketikun/canvas-agent/drama/novel-chapters";
import { productionImageModel, dramaProductionPlanSchema, type DramaProductionPlan } from "@basketikun/canvas-agent/drama/production-contract";

import { DB_FILE, MEDIA_DIR, ensureDataDirs } from "./config.js";
import { prepareDatabaseUpgrade, DATABASE_SCHEMA_VERSION, MINIMUM_DATABASE_SCHEMA_VERSION } from "./database-upgrade.js";
import { createDatabaseSnapshot } from "./database-snapshots.js";
import { syncScriptNodeEdits } from "./drama/script-nodes.js";
import { syncH3ProductionEdits } from "./drama/canvas-production-sync.js";
import { syncImageReferenceEdits } from "./drama/image-inputs.js";
import { productionLayoutPlanSchema, type ProductionLayoutPlan, type ProductionLayoutReceipt } from "@basketikun/canvas-agent/drama/production-contract";
import { completedImageSlots, dropImageSlots, entityImageTarget, entityNodeImageUpdates, sharedEntityOutput, imageSourceStatus, linkedCharacterImageUpdates } from "./canvas/image-result-slots.js";
import { applyCanvasProjectOperations, canonicalizeH3References, isH3CanvasNode, registerH3ReferenceAssets, type CanvasOperation, type CanvasOperationResult } from "./canvas/project-ops.js";
import { handOffUnboundClipVideoModels } from "./drama/studio-clip-video-models.js";
import { prepareClientCanvasOperation, stripCanvasLocalViewState } from "./canvas/operation-authority.js";
import { addedNodeIds, clipRecreated, collaborationError, commandFingerprint, type CanvasCommandContext, type CanvasCommit } from "./canvas/collaboration.js";
import { redactInlineMedia } from "./engine-contract/redact-inline-media.js";
import * as Y from "yjs";
import { textSuggestionInputSchema, type CanvasTextSuggestion } from "@basketikun/canvas-agent/schemas";
import { h3ResultHistory, restoredH3Output, selectionAtStart, manualSelectionWins } from "./canvas/h3-task-writeback.js";
import { H3_RUNTIME_SEGMENT_FIELDS, selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { withH3ParameterEdits } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { editedTextTargets, loadTextDocument, readText, replaceText, textKey, textOperation, textTargetSchema, type CanvasTextTarget } from "./canvas/collaborative-text.js";
import { reconstructCanvasHistory } from "./canvas/history-maintenance.js";
import { drainSharedProjections, enqueueSharedProjections } from "./canvas/shared-projection-outbox.js";
import { canonicalSharedAssetIds, captureAssetEdits, deleteDramaAsset, normalizeAssetInsertion, projectAsset, propagateAssetChanges, resolveProjectAssets, stripProjectAssets, syncSharedCanvasAssetRecords, validateAssetOperation, writeDramaAsset, type AssetWriteCommand } from "./canvas/drama-asset-library.js";
import type { RuntimeTask, RuntimeTaskStatus, RuntimeTaskEvent, GenerationLog, GenerationLogStatus, MediaFile, WorkflowFieldType, WorkflowField, WorkflowConfig, WorkflowRunTarget, WorkflowConfigRow } from "./engine-contract/contracts.js";

// ── Types ──────────────────────────────────────────────────────────────────────
// 任务 / 媒体 / 工作流契约由画布自带的 engine-contract/ 与本地类型定义；此处 re-export 保持既有入口。

export type { RuntimeTask, RuntimeTaskStatus, RuntimeTaskEvent, GenerationLog, GenerationLogStatus, MediaFile, WorkflowFieldType, WorkflowField, WorkflowConfig, WorkflowRunTarget, WorkflowConfigRow };

function taskSearchFields(kind: string, input: Record<string, unknown>, params: Record<string, unknown>) {
    const inputParams = recordOf(input.params);
    const binding = recordOf(params.canvasBinding);
    const projectId = String(input.projectId || params.projectId || binding.projectId || "") || null;
    const nodeId = String(input.nodeId || inputParams.nodeId || params.nodeId || binding.nodeId || "") || null;
    const segmentId = String(input.segmentId || inputParams.segmentId || params.segmentId || binding.segmentId || "") || null;
    const model = String(params.model || params.modelName || input.model || "") || null;
    const executor = String(params.executor || (kind.startsWith("comfyui:") ? "comfy" : kind));
    const search = `${kind} ${executor} ${model || ""}`;
    return { projectId, nodeId, segmentId, model, isImage: /image/i.test(search) ? 1 : 0, isVideo: /video|h3/i.test(search) ? 1 : 0 };
}
export type McpObservabilityEventInput = {
    sessionId: string; traceId: string; event: "tool.started" | "tool.succeeded" | "tool.failed"; tool: string;
    projectId?: string; nodeId?: string; operationId?: string; taskId?: string;
    durationMs?: number; errorCode?: string; recoverable?: boolean; suggestedTool?: string;
    inputSummary?: Record<string, unknown>; outputSummary?: Record<string, unknown>;
};
export type McpObservabilityEvent = McpObservabilityEventInput & { id: string; createdAt: string };
export type AssetFolder = { id: string; name: string; parentId: string | null; createdAt: string };
export type CanvasFolder = {
    id: string; name: string; createdAt: string; updatedAt?: string;
    outline?: string; description?: string; coverStorageKey?: string | null; tags?: string[];
    /** 画布侧创建的普通文件夹为 false；旧客户端未传时按短剧兼容。 */
    isDrama?: boolean;
    sharedAssetCanvasId?: string | null;
    productionPlan?: DramaProductionPlan;
    expectedPlanningUpdatedAt?: string;
};
export type Asset = {
    id: string; kind: string; title: string; coverUrl: string; tags: string[];
    folderId: string | null; dramaId?: string | null; data: Record<string, unknown>; note: string | null;
    source: string | null; metadata: Record<string, unknown>;
    createdAt: string; updatedAt: string;
};
export type McpCommandReceipt = {
    operationId: string;
    tool: string;
    targetId: string | null;
    projectId?: string | null;
    status: "prepared" | "committed" | "rejected";
    requestHash: string;
    committedRevision?: number;
    snapshotAvailable?: boolean;
    receipt?: Record<string, unknown>;
    payload?: Record<string, unknown>;
    error?: { code: string; message: string };
};
export type DramaEpisode = {
    id: string;
    dramaId: string;
    episodeNumber: number;
    title: string;
    synopsis: string;
    fullPlot: string;
    /** 本集素材类型：novel / script / storyboard，空串表示老数据（按 novel 看待）。 */
    sourceFormat: string;
    /** 建集时导入的原文真值；与 fullPlot（生成/编辑后的剧情正文）分开存。 */
    sourceText: string;
    canvasId: string | null;
    /** 成片真列：列空时读取端回退制作稿 draft_json 的 director.workflow.finalResource。 */
    finalResource: string;
    finalStale: boolean;
    subtitleSrt: string;
    createdAt: string;
    updatedAt: string;
    /** 强一致分集：本集覆盖的稳定章节 ID（来自 source_chapters.id），按章序排列。 */
    chapterIds: string[];
};

/** 拆章结果里的一章：带后端持久化的稳定 ID 与章节级原文编辑版本。 */
export type SourceChapter = {
    id: string;
    dramaId: string;
    chapterIndex: number;
    title: string;
    body: string;
    bodyHash: string;
    chars: number;
    /** 素材类型（novel/script/storyboard）；影策真值按集存，这里冗余在章上供按章编辑回读，写时同步到覆盖的集。 */
    sourceFormat: string;
    /** 章节原文编辑版本号：每次真正改动正文/标题/素材类型自增，供 PATCH 乐观锁。 */
    revision: number;
    /** 章节原文最后改动时间（ISO），与 revision 一起构成乐观锁。 */
    updatedAt: string;
};

/** 素材类型合法值（影策 production.SourceNovel/SourceScript/SourceStoryboard）。 */
export const SOURCE_CHAPTER_FORMATS = new Set(["novel", "script", "storyboard"]);

/** 章节原文写入冲突（版本不符或目标不存在），由路由映射成 404/409。 */
export class SourceChapterWriteError extends Error {
    constructor(message: string, public readonly code: "NOT_FOUND" | "CONFLICT" | "VALIDATION") {
        super(message);
        this.name = "SourceChapterWriteError";
    }
}

/** 剧目级分集规划游标：plan_cursor 指向下一待规划章序号，plan_done 后整份规划锁写。 */
export type EpisodePlanningState = {
    dramaId: string;
    episodeMode: string;
    planCursor: number;
    planDone: boolean;
    sourceFingerprint: string;
    lastChapterIndex: number;
    batchChapters: number;
    batchChars: number;
    updatedAt: string;
};

/** 批量建集的一集：chapterIds 是稳定章节 ID，chapterIndices 只用于快照/校验。 */
export type PlannedEpisode = {
    episodeNumber: number;
    title: string;
    synopsis: string;
    hook: string;
    cliffhanger: string;
    chapterIds: string[];
    chapterIndices: number[];
};

export type CanvasProject = Record<string, unknown> & { id: string };

export type PluginDeclaration = {
    id: string;
    name: string;
    version: string;
    enabled: boolean;
    tools: Array<Record<string, unknown>>;
    updatedAt: string;
};

// ── Database ──────────────────────────────────────────────────────────────────

export class BackendDatabase {
    readonly db: DatabaseSync;
    private readonly mediaCatalog: SqliteMediaCatalog;
    private readonly generationHistory: SqliteGenerationHistory;
    private readonly mcpObservability: SqliteMcpObservability;
    private readonly filePath: string;
    private canvasCommitListener?: (commit: CanvasCommit) => void;
    /** Cache only the local snapshot. Shared sources may change independently of this revision. */
    private projectReadCache = new Map<string, { signature: string; json: string }>();

    onCanvasCommit(listener: (commit: CanvasCommit) => void) { this.canvasCommitListener = listener; }

    snapshotForMaintenance(family: string) {
        if (this.filePath === ":memory:" || this.filePath.includes("mode=memory")) return undefined;
        const snapshot = createDatabaseSnapshot(this.db, this.filePath, family);
        const verify = new DatabaseSync(snapshot, { readOnly: true });
        try {
            if (verify.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error("数据库快照完整性检查失败");
            if (verify.prepare("PRAGMA foreign_key_check").get()) throw new Error("数据库快照外键检查失败");
        } finally { verify.close(); }
        return snapshot;
    }

    constructor(file: string = DB_FILE) {
        this.filePath = file;
        const backup = prepareDatabaseUpgrade(file);
        if (backup) console.info(`[database] Pre-migration backup: ${backup}`);
        ensureDataDirs();
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        this.db = new DatabaseSync(file);
        this.mediaCatalog = new SqliteMediaCatalog(this.db);
        this.generationHistory = new SqliteGenerationHistory(this.db, (id, nodeId) => this.canvasPointView(id, nodeId), key => this.getMediaFile(key));
        this.mcpObservability = new SqliteMcpObservability(this.db, { get: key => this.getSetting(key), set: (key, value) => this.setSetting(key, value) });
        // SQL routing queries still see ordinary JSON, including for compressed inputs.
        this.db.function("stored_json_text", { deterministic: true }, storedJsonText);
        // WAL 只允许一个写者：并发写（另一个 Backend 实例、备份脚本、维护命令）时默认会立刻抛
        // SQLITE_BUSY「database is locked」，生成任务因此失败。给写锁排队 5 秒，短暂争用自动等待。
        this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        try { this.migrate(); }
        catch (error) { this.db.close(); throw error; }
        // 全自动流水线队列表 + 强一致分集表：独立 DDL 补建，不升 schema version（见 database-schema.ts 注释）。
        this.db.exec(DRAMA_PIPELINE_DDL);
        this.db.exec(DRAMA_OPERATION_RECEIPTS_DDL);
        this.db.exec(DRAMA_EPISODE_PLANNING_DDL);
        this.db.exec(CLIP_VIDEO_VERSIONS_DDL);
        this.db.exec(H3_TAIL_FRAME_DDL);
        this.db.exec(DIRECTOR_SOURCE_MIGRATIONS_DDL);
        // Legacy column-only readers need not initialize an executor. A complete
        // runtime always installs both safety triggers; fail closed on DDL errors.
        if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()) {
            this.db.exec("BEGIN IMMEDIATE");
            try { this.db.exec(FOLDER_ADMISSION_DDL); this.db.exec("COMMIT"); }
            catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); this.db.close(); throw error; }
        }
        this.ensureDirectorSourceMigrationsPrimaryKey();
        this.ensureEpisodePlanningColumns();
        this.ensureSourceChapterColumns();
        this.ensureGenerationLogSourceColumn();
        this.ensurePipelineLeaseColumns();
        this.ensureEpisodeFinalColumns();
        this.ensureClipVideoTakeColumns();
    }

    /** clip_video_versions 的 take 列补建（老库幂等 ALTER，不升 schema version）。 */
    /** 迁移台账早期版本以 operation_id 单列作主键；旧库已建表时 IF NOT EXISTS 不会更新约束，按现定义重建并保留全部回执行。 */
    private ensureDirectorSourceMigrationsPrimaryKey() {
        const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='director_source_migrations'").get();
        if (!table) return;
        const pk = (this.db.prepare("PRAGMA table_info(director_source_migrations)").all() as Array<{ name: string; pk: number }>)
            .filter(column => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map(column => column.name);
        if (pk.join(",") === "owner_kind,owner_id,operation_id") return;
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db.exec(`CREATE TABLE director_source_migrations_next (
                operation_id TEXT NOT NULL,
                owner_kind TEXT NOT NULL,
                owner_id TEXT NOT NULL,
                mode TEXT NOT NULL,
                source_revision INTEGER NOT NULL,
                result_revision INTEGER NOT NULL,
                canvas_id TEXT,
                canvas_revision INTEGER,
                result_canvas_revision INTEGER,
                before_snapshot_json TEXT NOT NULL,
                after_snapshot_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'applied',
                created_at TEXT NOT NULL,
                rolled_back_at TEXT,
                PRIMARY KEY (owner_kind, owner_id, operation_id)
            )`);
            this.db.exec(`INSERT OR REPLACE INTO director_source_migrations_next
                (operation_id, owner_kind, owner_id, mode, source_revision, result_revision, canvas_id, canvas_revision, result_canvas_revision, before_snapshot_json, after_snapshot_json, status, created_at, rolled_back_at)
                SELECT operation_id, owner_kind, owner_id, mode, source_revision, result_revision, canvas_id, canvas_revision, result_canvas_revision, before_snapshot_json, after_snapshot_json, status, created_at, rolled_back_at FROM director_source_migrations`);
            this.db.exec("DROP TABLE director_source_migrations");
            this.db.exec("ALTER TABLE director_source_migrations_next RENAME TO director_source_migrations");
            this.db.exec("CREATE INDEX IF NOT EXISTS idx_director_source_migrations_owner ON director_source_migrations(owner_kind, owner_id, created_at)");
            this.db.exec("COMMIT");
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    private ensureClipVideoTakeColumns() {
        const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='clip_video_versions'").get();
        if (!exists) return;
        const columns = this.db.prepare("PRAGMA table_info(clip_video_versions)").all() as Array<{ name: string }>;
        for (const [name, ddl] of [
            ["kind", "TEXT NOT NULL DEFAULT 'video'"],
            ["adopted", "INTEGER NOT NULL DEFAULT 0"],
            ["sha256", "TEXT NOT NULL DEFAULT ''"],
            ["source_task_id", "TEXT NOT NULL DEFAULT ''"],
            ["provenance_json", "TEXT"],
        ] as Array<[string, string]>) {
            if (!columns.some((column) => column.name === name)) {
                this.db.exec(`ALTER TABLE clip_video_versions ADD COLUMN ${name} ${ddl}`);
            }
        }
    }

    /**
     * 成片真列（影策 final_resource_id/final_stale/subtitle_srt）：带默认值的增量列，老库空列
     * 读取端仍回退制作稿 draft.director.workflow.finalResource，不做全量迁移、不升 schema version。
     */
    private ensureEpisodeFinalColumns() {
        const columns = this.db.prepare("PRAGMA table_info(drama_episodes)").all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === "final_resource")) {
            this.db.exec("ALTER TABLE drama_episodes ADD COLUMN final_resource TEXT NOT NULL DEFAULT ''");
        }
        if (!columns.some((column) => column.name === "final_stale")) {
            this.db.exec("ALTER TABLE drama_episodes ADD COLUMN final_stale INTEGER NOT NULL DEFAULT 0");
        }
        if (!columns.some((column) => column.name === "subtitle_srt")) {
            this.db.exec("ALTER TABLE drama_episodes ADD COLUMN subtitle_srt TEXT NOT NULL DEFAULT ''");
        }
    }

    /** 成片真列写入（与制作稿 workflow.finalResource 双写；列为空时读侧回退 JSON）。 */
    setEpisodeFinalResource(id: string, patch: { storageKey?: string; stale?: boolean; subtitleSrt?: string }): void {
        const sets: string[] = [];
        const values: Array<string | number | null> = [];
        if (patch.storageKey !== undefined) { sets.push("final_resource=?"); values.push(String(patch.storageKey)); }
        if (patch.stale !== undefined) { sets.push("final_stale=?"); values.push(patch.stale ? 1 : 0); }
        if (patch.subtitleSrt !== undefined) { sets.push("subtitle_srt=?"); values.push(String(patch.subtitleSrt)); }
        if (!sets.length) return;
        sets.push("updated_at=?"); values.push(new Date().toISOString(), id);
        this.db.prepare(`UPDATE drama_episodes SET ${sets.join(", ")} WHERE id=?`).run(...values);
    }

    /**
     * 段成片换件后核对集级成片清单：清单仍指向该段旧 storageKey 时把成片标过期（final_stale 真列）。
     * 读取端 finalStale 为真列与制作稿 JSON stale 的或，写一列即可点亮界面与审片入口。
     * 重跑/换件不会重合成 compose 快照；不核对会让成片永远「不 stale」，审片与交付读到旧链。
     */
    markFinalStaleOnResultMove(canvasProjectId: string, segmentId: string, newStorageKey: string): boolean {
        if (!canvasProjectId || !segmentId || !newStorageKey) return false;
        const ep = this.db.prepare("SELECT id FROM drama_episodes WHERE canvas_id=?").get(canvasProjectId) as { id?: string } | undefined;
        if (!ep?.id) return false;
        const prod = this.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(ep.id) as { draft_json?: unknown } | undefined;
        let clips: unknown;
        try {
            const doc = decodeStoredJson<{ director?: { workflow?: { finalResource?: { clipManifest?: { clips?: unknown } } } } }>(prod?.draft_json);
            clips = doc?.director?.workflow?.finalResource?.clipManifest?.clips;
        } catch { return false; }
        if (!Array.isArray(clips)) return false;
        const hit = clips.find((item) => {
            const entry = item as Record<string, unknown>;
            return String(entry.segmentId || "") === segmentId || String(entry.targetId || "") === segmentId;
        }) as Record<string, unknown> | undefined;
        if (!hit || String(hit.storageKey || "") === String(newStorageKey)) return false;
        this.setEpisodeFinalResource(ep.id, { stale: true });
        return true;
    }

    /** 流水线行级租约补列（老库重开不丢队列）：幂等 ALTER，不升 schema version。 */
    private ensurePipelineLeaseColumns() {
        const columns = this.db.prepare("PRAGMA table_info(drama_pipelines)").all() as Array<{ name: string }>;
        for (const name of ["lease_owner", "lease_token", "lease_until"]) {
            if (!columns.some((column) => column.name === name)) {
                this.db.exec(`ALTER TABLE drama_pipelines ADD COLUMN ${name} TEXT`);
            }
        }
    }

    /** generation_logs 来源列补列（老库重开不丢历史日志）：幂等 ALTER，不升 schema version。 */
    private ensureGenerationLogSourceColumn() {
        const columns = this.db.prepare("PRAGMA table_info(generation_logs)").all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === "source")) {
            // 历史日志都是真实生成回写产生的，缺省 pipeline 是事实而非臆造。
            this.db.exec("ALTER TABLE generation_logs ADD COLUMN source TEXT NOT NULL DEFAULT 'pipeline'");
        }
    }

    /** drama_episodes 补列用幂等 ALTER：SQLite 没有 ADD COLUMN IF NOT EXISTS。 */
    private ensureEpisodePlanningColumns() {
        const columns = this.db.prepare("PRAGMA table_info(drama_episodes)").all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === "chapter_ids_json")) {
            this.db.exec("ALTER TABLE drama_episodes ADD COLUMN chapter_ids_json TEXT NOT NULL DEFAULT '[]'");
        }
        // 原文素材两列对齐 full_plot 的默认值；老库重开不会丢原文，也不另建副本。
        if (!columns.some((column) => column.name === "source_format")) {
            this.db.exec("ALTER TABLE drama_episodes ADD COLUMN source_format TEXT NOT NULL DEFAULT ''");
        }
        if (!columns.some((column) => column.name === "source_text")) {
            this.db.exec("ALTER TABLE drama_episodes ADD COLUMN source_text TEXT NOT NULL DEFAULT ''");
        }
    }

    /** 章节级原文编辑链补列（老库 source_chapters 只有正文/哈希/字数）：幂等 ALTER，不升 schema version。 */
    private ensureSourceChapterColumns() {
        const columns = this.db.prepare("PRAGMA table_info(source_chapters)").all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === "source_format")) {
            this.db.exec("ALTER TABLE source_chapters ADD COLUMN source_format TEXT NOT NULL DEFAULT ''");
        }
        if (!columns.some((column) => column.name === "revision")) {
            this.db.exec("ALTER TABLE source_chapters ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
        }
        if (!columns.some((column) => column.name === "updated_at")) {
            this.db.exec("ALTER TABLE source_chapters ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
        }
    }

    close() { this.db.close(); }

    private migrate() {
        const versions = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
        const version = versions ? Number(this.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version ?? 0) : 0;
        if (version === DATABASE_SCHEMA_VERSION) return;
        // schema 54（阶段1）：加 episode_segment_prompt_states 并回填。53 库直接走本步；52 库先跑存储格式收敛再走本步。
        // 旧库重开若只差本表（53→54），不重放 52 存储格式（该格式已在 53 收敛，重复执行会误判旧 gzip）。
        const PREVIOUS_SCHEMA_VERSION = 53;
        if (version !== 0 && version !== MINIMUM_DATABASE_SCHEMA_VERSION && version !== PREVIOUS_SCHEMA_VERSION && version !== 54 && version !== 55) throw new Error(`Unsupported database schema version ${version}; upgrade to schema 52 with the previous Backend first.`);
        if (!versions && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()) throw new Error("Unversioned existing database; refusing to initialize over user data.");
        if (versions && version === 0) throw new Error("Empty schema version history; refusing to modify existing data.");
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (!versions) this.db.exec(CURRENT_DATABASE_SCHEMA);
            else if (version === MINIMUM_DATABASE_SCHEMA_VERSION) {
                migrateStorageFormat(this.db);
                this.db.exec(`CREATE TABLE IF NOT EXISTS episode_segment_prompt_states (
                        episode_id TEXT NOT NULL REFERENCES drama_episodes(id) ON DELETE CASCADE,
                        segment_id TEXT NOT NULL,
                        prompt_status TEXT NOT NULL DEFAULT 'none',
                        prompt_error TEXT,
                        prompt_revision INTEGER NOT NULL DEFAULT 0,
                        input_hash TEXT NOT NULL DEFAULT '',
                        task_id TEXT,
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (episode_id, segment_id)
                    )`);
                this.db.exec("CREATE INDEX IF NOT EXISTS episode_segment_prompt_states_task ON episode_segment_prompt_states(task_id)");
                backfillSegmentPromptStates(this.db, new Date().toISOString());
            } else if (version === 53) {
                // 53 → 54：仅建表 + 回填，不动 52 存储格式列。
                this.db.exec(`CREATE TABLE IF NOT EXISTS episode_segment_prompt_states (
                        episode_id TEXT NOT NULL REFERENCES drama_episodes(id) ON DELETE CASCADE,
                        segment_id TEXT NOT NULL,
                        prompt_status TEXT NOT NULL DEFAULT 'none',
                        prompt_error TEXT,
                        prompt_revision INTEGER NOT NULL DEFAULT 0,
                        input_hash TEXT NOT NULL DEFAULT '',
                        task_id TEXT,
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (episode_id, segment_id)
                    )`);
                this.db.exec("CREATE INDEX IF NOT EXISTS episode_segment_prompt_states_task ON episode_segment_prompt_states(task_id)");
                backfillSegmentPromptStates(this.db, new Date().toISOString());
            }
            this.db.exec(SHARED_IDENTITY_DDL + SHARED_PROJECTION_OUTBOX_DDL); // 54 → 55: additive only, no historical backfill.
            this.db.exec(EPISODE_STRUCTURE_DDL); // 55 → 56: durable inheritance receipt tables, no historical backfill.
            this.db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)").run(DATABASE_SCHEMA_VERSION, new Date().toISOString());
            this.db.exec("COMMIT");
        } catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw error; }
    }

    /** The production row that owns this canvas, when it is an archived episode's canvas. */
    archivedEpisodeForCanvas(projectId: string): { episodeId: string; archivedAt: string } | undefined {
        const row = this.db.prepare(`SELECT e.id AS episodeId, p.archived_at AS archivedAt
            FROM drama_episodes e JOIN episode_productions p ON p.episode_id = e.id
            WHERE e.canvas_id = ? AND p.archived_at IS NOT NULL`).get(projectId) as { episodeId: string; archivedAt: string } | undefined;
        return row;
    }

    // ── canvas_projects ───────────────────────────────────────────────────

    listCanvasProjects(): CanvasProject[] {
        const rows = this.db.prepare("SELECT id FROM canvas_projects ORDER BY updated_at DESC").all() as Array<{ id: string }>;
        return rows.flatMap(({ id }) => { const project = this.getCanvasProject(id); return project ? [project] : []; });
    }

    /**
     * 反查引用段用的轻量节点投影：一次查询只取项目/节点 id 与原始 metadata，
     * 不重建项目头、连线，也不做共享资产解析（反查只读 ID 与段字段）。
     */
    listCanvasNodesForRestyle(): Array<{ projectId: string; nodeId: string; type: string; metadata: Record<string, unknown> }> {
        const rows = this.db.prepare("SELECT project_id AS projectId, node_id AS nodeId, node_json AS nodeJson FROM canvas_nodes ORDER BY project_id, ordinal").all() as Array<{ projectId: string; nodeId: string; nodeJson: string }>;
        return rows.flatMap(({ projectId, nodeId, nodeJson }) => {
            try {
                const node = JSON.parse(nodeJson) as Record<string, unknown>;
                if (!node || typeof node !== "object" || Array.isArray(node)) return [];
                const metadata = node.metadata;
                const safeMetadata = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
                return [{ projectId, nodeId, type: String(node.type || ""), metadata: safeMetadata }];
            } catch { return []; }
        });
    }

    listCanvasProjectsByEpisode(episodeId: string): CanvasProject[] {
        const ep = this.getDramaEpisode(episodeId);
        if (!ep || !ep.canvasId) return [];
        const proj = this.getCanvasProject(ep.canvasId);
        return proj ? [proj] : [];
    }

    listCanvasProjectsByDrama(dramaId: string): Array<{ episode: DramaEpisode; canvas: CanvasProject | null }> {
        const episodes = this.listDramaEpisodes(dramaId);
        return episodes.map((episode) => ({
            episode,
            canvas: episode.canvasId ? this.getCanvasProject(episode.canvasId) : null,
        }));
    }

    listCanvasProjectSummaries(filter?: { episodeId?: string; id?: string }): CanvasProject[] {
        const episode = filter?.episodeId ? this.getDramaEpisode(filter.episodeId) : undefined;
        if (filter?.episodeId && !episode?.canvasId) return [];
        const id = episode?.canvasId || filter?.id;
        const rows = this.db.prepare(`SELECT id, updated_at AS updatedAt,
            json_extract(data_json, '$.title') AS title,
            json_extract(data_json, '$.createdAt') AS createdAt,
            COALESCE(json_extract(data_json, '$.revision'), 0) AS revision,
            node_count AS nodeCount, connection_count AS connectionCount
            FROM canvas_projects ${id ? "WHERE id = ?" : ""} ORDER BY updated_at DESC`).all(...(id ? [id] : [])) as CanvasProject[];
        return episode ? rows.map(row => ({ ...row, episodeId: episode.id, dramaId: episode.dramaId })) : rows;
    }

    /** 同一条 SQLite 查询取得 revision 与节点目录，避免把完整 metadata 载入 MCP。 */
    getCanvasProjectIndex(id: string, ifRevision?: number): Record<string, unknown> | null {
        const rows = this.db.prepare(`SELECT p.id, p.updated_at AS updatedAt,
            json_extract(p.data_json, '$.title') AS title,
            COALESCE(json_extract(p.data_json, '$.revision'), 0) AS revision,
            p.node_count AS nodeCount,
            p.connection_count AS connectionCount,
            json_extract(n.node_json, '$.id') AS nodeId,
            json_extract(n.node_json, '$.type') AS nodeType,
            COALESCE(json_extract(n.node_json, '$.metadata.sharedAssetReference.edits.title.value'), json_extract(n.node_json, '$.title'), (SELECT json_extract(s.node_json, '$.title') FROM canvas_nodes s WHERE s.project_id=json_extract(n.node_json, '$.metadata.sharedAssetReference.sourceProjectId') AND s.node_id=json_extract(n.node_json, '$.metadata.sharedAssetReference.sourceNodeId'))) AS nodeTitle,
            json_extract(n.node_json, '$.metadata.generationMode') AS generationMode
            FROM canvas_projects p
            LEFT JOIN canvas_nodes n
                ON n.project_id = p.id AND COALESCE(json_extract(p.data_json, '$.revision'), 0) <> ?
            WHERE p.id = ? ORDER BY n.ordinal`)
            .all(ifRevision ?? -1, id) as Array<Record<string, unknown>>;
        if (!rows.length) return null;
        const first = rows[0];
        return {
            id: first.id, title: first.title, updatedAt: first.updatedAt,
            revision: Number(first.revision), nodeCount: Number(first.nodeCount),
            connectionCount: Number(first.connectionCount),
            ...(ifRevision === Number(first.revision) ? { unchanged: true } : {
                nodes: rows.filter((row) => row.nodeId != null).map((row) => ({
                    id: row.nodeId, type: row.nodeType, title: row.nodeTitle,
                    ...(row.generationMode ? { generationMode: row.generationMode } : {}),
                })),
            }),
        };
    }

    getCanvasProjectNodeSnapshot(id: string, nodeIds?: string[], selection = false, options: { includeConnections?: boolean } = {}): Record<string, unknown> | null {
        return withProjectRead(this.db, () => {
            const header = this.db.prepare("SELECT id, updated_at AS updatedAt, json_extract(data_json, '$.title') AS title, COALESCE(json_extract(data_json, '$.revision'),0) AS revision, json_extract(data_json, '$.selectedNodeIds') AS selectedNodeIds, node_count AS nodeCount, connection_count AS connectionCount FROM canvas_projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
            if (!header) return null;
            const selected = selection ? JSON.parse(String(header.selectedNodeIds || "[]")) : undefined;
            // 选区模式下 nodeIds 是实时选区，与持久选区在同一快照内合并后只读取、解析一次。
            const requested = (nodeIds || []).map(String).filter(Boolean);
            const ids = [...new Set(Array.isArray(selected) ? [...selected.map(String), ...requested] : requested)];
            const nodes = readOrderedNodes(this.db, id, ids);
            let edgeIds = options.includeConnections === false ? [] : ids;
            if (selection && edgeIds.length > nodes.length && (nodes.length || nodeIds?.length)) {
                // 保持原始 REST 连线范围：有效持久节点和实时 ID；两者全空时保留原持久选区。
                edgeIds = [...new Set([...nodes.map(node => String(node.id)), ...requested])];
            }
            const connections = edgeIds.length ? readOrderedConnections(this.db, id, edgeIds) : [];
            return { id, title: String(header.title || ""), updatedAt: String(header.updatedAt || ""), revision: Number(header.revision || 0), nodeCount: Number(header.nodeCount || 0), connectionCount: Number(header.connectionCount || 0), nodes: resolveProjectAssets(this, { id, nodes }).nodes, connections };
        });
    }

    /** Read one graph page in the same transaction as its counts and incident edges, not a full canvas. */
    getCanvasGraphPage(id: string, offset: number, limit: number): Record<string, unknown> | null {
        return withProjectRead(this.db, () => {
            const ids = this.db.prepare("SELECT node_id FROM canvas_nodes WHERE project_id=? ORDER BY ordinal LIMIT ? OFFSET ?")
                .all(id, limit, offset).map(row => String(row.node_id));
            const project = this.getCanvasProjectNodeSnapshot(id, ids, false, { includeConnections: false });
            if (!project) return null;
            const entireGraph = offset === 0 && ids.length === Number(project.nodeCount);
            return { ...project, connections: entireGraph ? readOrderedConnections(this.db, id) : ids.length ? readOrderedConnections(this.db, id, ids) : [] };
        });
    }

    getCanvasH3NodeSummary(id: string, nodeId: string): Record<string, unknown> | null {
        const rows = this.db.prepare(`SELECT p.id, p.updated_at AS updatedAt, json_extract(p.data_json,'$.title') AS projectTitle, COALESCE(json_extract(p.data_json,'$.revision'),0) AS revision, json_extract(n.node_json,'$.id') AS nodeId, json_extract(n.node_json,'$.type') AS nodeType, json_extract(n.node_json,'$.title') AS nodeTitle, json_extract(s.value,'$.id') AS segmentId, json_extract(s.value,'$.sourceShotId') AS sourceShotId, json_extract(s.value,'$.productionClipProjection.targetId') AS targetId, json_extract(s.value,'$.title') AS segmentTitle, json_extract(s.value,'$.status') AS segmentStatus, (json_type(s.value,'$.result') IS NOT NULL OR json_extract(s.value,'$.resultStorageKey') IS NOT NULL) AS hasResult FROM canvas_projects p LEFT JOIN canvas_nodes n ON n.project_id=p.id AND n.node_id = ? LEFT JOIN json_each(n.node_json,'$.metadata.segments') s WHERE p.id = ? ORDER BY CAST(s.key AS INTEGER)`).all(nodeId, id) as Array<Record<string, unknown>>;
        if (!rows.length) return null;
        const first = rows[0];
        const production = this.db.prepare(`SELECT p.episode_id AS ownerId, 'episode' AS ownerKind, p.revision, p.draft_json AS snapshot
            FROM episode_productions p JOIN drama_episodes e ON e.id=p.episode_id WHERE e.canvas_id=?
            UNION ALL SELECT project_id AS ownerId, 'canvas' AS ownerKind, revision, draft_json AS snapshot
            FROM canvas_productions WHERE project_id=?`).get(id, id) as { ownerId: string; ownerKind: string; revision: number; snapshot: string } | undefined;
        const numbering = production ? productionNumbering(JSON.parse(production.snapshot).director?.source || {}) : undefined;
        const segments = rows.filter(row => row.segmentId != null).map(row => ({ id: row.segmentId, sourceShotId: row.sourceShotId || "", title: row.segmentTitle || "", status: row.segmentStatus || "idle",
            ...(row.targetId ? { productionClipProjection: { targetId: row.targetId }, productionNumbering: numbering?.clips.find(clip => clip.segmentId === row.targetId) || null } : {}),
            ...(Number(row.hasResult) === 1 ? { result: true } : {}) }));
        const nodes = first.nodeId == null ? [] : [{ id: first.nodeId, type: first.nodeType, title: first.nodeTitle || "", metadata: { segments, ...(production ? { productionOwnerKind: production.ownerKind, productionOwnerId: production.ownerId, productionRevision: production.revision } : {}) } }];
        return { id: first.id, title: first.projectTitle || "", updatedAt: first.updatedAt, revision: Number(first.revision || 0), nodes };
    }

    getCanvasProjectH3Context(id: string, nodeId: string, segmentId?: string, requestedDependencies: { sourceNodeIds?: string[]; assetIds?: string[]; segmentIds?: string[]; savedOnly?: boolean } = {}): Record<string, unknown> | null {
        return withProjectRead(this.db, () => {
            const header = this.db.prepare("SELECT id, updated_at AS updatedAt, json_extract(data_json, '$.title') AS title, COALESCE(json_extract(data_json, '$.revision'),0) AS revision FROM canvas_projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
            if (!header) return null;
            const [target] = readOrderedNodes(this.db, id, [nodeId]);
            if (!target) return { id, title: String(header.title || ""), revision: Number(header.revision || 0), updatedAt: String(header.updatedAt || ""), nodes: [], referenceCatalog: [] };
            const metadata = target.metadata && typeof target.metadata === "object" ? target.metadata as Record<string, unknown> : {};
            const allSegments = Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
            const requested = requestedDependencies.segmentIds ? new Set(requestedDependencies.segmentIds) : undefined;
            // segmentId/segmentIds 同时接受画布 Clip ID 与制作段 ID（productionClipProjection.targetId）：
            // 制作侧调用方手里拿到的往往是制作段 ID，两套身份都要能命中。
            // segmentId 未命中时返回全量段而不是空数组，让调用方错误回执能列出当前时间线供纠错。
            const segmentIdOf = (segment: Record<string, unknown>) => String(segment.id || "");
            const targetIdOf = (segment: Record<string, unknown>) => String((segment.productionClipProjection as Record<string, unknown> | undefined)?.targetId || "");
            const segments = segmentId
                ? (allSegments.some(segment => segmentIdOf(segment) === segmentId || targetIdOf(segment) === segmentId)
                    ? allSegments.filter(segment => segmentIdOf(segment) === segmentId || targetIdOf(segment) === segmentId)
                    : allSegments)
                : requested ? allSegments.filter(segment => requested.has(segmentIdOf(segment)) || (Boolean(targetIdOf(segment)) && requested.has(targetIdOf(segment)))) : allSegments;
            if (requestedDependencies.savedOnly) {
                return { id, title: String(header.title || ""), revision: Number(header.revision || 0), updatedAt: String(header.updatedAt || ""), nodes: [{ id: target.id, type: target.type, title: target.title, metadata: { segments } }] };
            }
            const assetIds = new Set((requestedDependencies.assetIds || []).map(String).map(value => value.trim()).filter(Boolean));
            const sourceNodeIds = new Set((requestedDependencies.sourceNodeIds || []).map(String).map(value => value.trim()).filter(Boolean));
            for (const segment of segments) {
                for (const binding of Array.isArray(segment.referenceBindings) ? segment.referenceBindings as Array<Record<string, unknown>> : []) {
                    if (binding.assetId) assetIds.add(String(binding.assetId));
                    if (binding.sourceNodeId) sourceNodeIds.add(String(binding.sourceNodeId));
                    if (binding.nodeId) sourceNodeIds.add(String(binding.nodeId));
                }
                for (const group of Object.values(segment.h3CharacterGroups && typeof segment.h3CharacterGroups === "object" ? segment.h3CharacterGroups as Record<string, unknown> : {})) {
                    if (group && typeof group === "object" && (group as Record<string, unknown>).characterNodeId) sourceNodeIds.add(String((group as Record<string, unknown>).characterNodeId));
                }
                for (const field of ["refItems", "refs"]) {
                    const legacy = segment[field];
                    const values = Array.isArray(legacy) ? legacy : legacy && typeof legacy === "object" ? Object.values(legacy as Record<string, unknown>).flatMap(value => Array.isArray(value) ? value : [value]) : [];
                    for (const value of values) if (value && typeof value === "object") {
                        const ref = value as Record<string, unknown>;
                        if (ref.assetId) assetIds.add(String(ref.assetId));
                        if (ref.nodeId || ref.sourceNodeId) sourceNodeIds.add(String(ref.nodeId || ref.sourceNodeId));
                    }
                }
            }
            const assetList = [...assetIds];
            const assets = assetList.length ? this.db.prepare("SELECT r.value AS value FROM canvas_projects p, json_each(p.data_json, '$.referenceCatalog') r WHERE p.id = ? AND json_extract(r.value, '$.id') IN (SELECT value FROM json_each(?))").all(id, JSON.stringify(assetList)) as Array<{ value: string }> : [];
            for (const row of assets) { const source = (JSON.parse(row.value) as Record<string, unknown>).sourceNodeId; if (source) sourceNodeIds.add(String(source)); }
            const sourceIds = [...sourceNodeIds].filter(value => value !== nodeId);
            const referenceAssets = assets.map(row => JSON.parse(row.value));
            const referenceNodes = readOrderedNodes(this.db, id, sourceIds);
            if (segmentId) metadata.segments = segments;
            return { id, title: String(header.title || ""), revision: Number(header.revision || 0), updatedAt: String(header.updatedAt || ""), nodes: resolveProjectAssets(this, { id, nodes: [target, ...referenceNodes] }).nodes, referenceCatalog: referenceAssets };
        });
    }

    createCanvasProject(input: CanvasProject, withinTransaction = false) {
        if (typeof input?.id !== "string" || !input.id.trim()) throw new Error("project.id 必填");
        const project = stripCanvasLocalViewState(input as unknown as Record<string, unknown>) as unknown as CanvasProject;
        const referenceArchives: Array<{ nodeId: string; segmentId: string; legacy: string }> = [];
        for (const node of Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : []) {
            if (!isH3CanvasNode(node)) continue;
            canonicalizeH3References(node, (segment, index) => referenceArchives.push({
                nodeId: String(node.id || ""),
                segmentId: String(segment.id || `index:${index}`),
                legacy: JSON.stringify({ refItems: segment.refItems, refs: segment.refs }),
            }));
            registerH3ReferenceAssets(project as unknown as Record<string, unknown>, node);
        }
        delete project.folderId;
        // revision 是后台权威顺序；导入/新建均从零开始，不能把外部版本带进本地日志。
        project.revision = 0;
        const seedHash = (value: CanvasProject) => {
            const { revision: _revision, updatedAt: _updatedAt, createdAt: _createdAt, folderId: _folderId, ...seed } = value;
            return commandFingerprint(seed);
        };
        this.db.exec(withinTransaction ? "SAVEPOINT create_shared_canvas" : "BEGIN IMMEDIATE");
        try {
            const current = this.getCanvasProject(project.id);
            if (current) {
                const checkpoint = this.db.prepare("SELECT revision, data_json FROM canvas_collaboration_checkpoints WHERE project_id = ?").get(project.id) as { revision: number; data_json: string } | undefined;
                if (!checkpoint || checkpoint.revision !== 0 || seedHash(JSON.parse(checkpoint.data_json)) !== seedHash(project)) {
                    throw Object.assign(collaborationError("PROJECT_EXISTS", "画布已存在，不能用整图覆盖；请提交增量操作或使用新 ID 导入"), { project: current, revision: current.revision });
                }
                this.db.exec(withinTransaction ? "RELEASE create_shared_canvas" : "COMMIT");
                return { project: current, created: false };
            }
            const now = new Date().toISOString();
            project.createdAt ||= now;
            project.updatedAt = now;
            const json = JSON.stringify(project);
            createStoredProject(this.db, project);
        this.invalidateProjectReadCache(project.id);
            const archive = this.db.prepare("INSERT INTO h3_reference_legacy_archive (project_id, node_id, segment_id, legacy_json, archived_at) VALUES (?, ?, ?, ?, ?)");
            for (const item of referenceArchives) archive.run(project.id, item.nodeId, item.segmentId, item.legacy, now);
            this.db.prepare("INSERT INTO canvas_collaboration_checkpoints (project_id, revision, data_json) VALUES (?, 0, ?)").run(project.id, json);
            this.db.exec(withinTransaction ? "RELEASE create_shared_canvas" : "COMMIT");
            return { project, created: true };
        } catch (error) {
            this.db.exec(withinTransaction ? "ROLLBACK TO create_shared_canvas; RELEASE create_shared_canvas" : "ROLLBACK");
            throw error;
        }
    }

    /** Text and archived Clip origins need a projected node, never the surrounding graph. */
    private canvasPointView(id: string, nodeId?: string): CanvasProject | null {
        return withProjectRead(this.db, () => {
            const header = readProjectHeader(this.db, id);
            if (!header) return null;
            const nodes = nodeId ? readOrderedNodes(this.db, id, [nodeId]) : [];
            return this.canvasProjectView({ ...header, nodes });
        });
    }

    getCanvasText(id: string, input: unknown) {
        const target = textTargetSchema.parse(input);
        const project = this.canvasPointView(id, target.nodeId);
        if (!project) throw new Error(`画布不存在: ${id}`);
        const text = readText(project, target);
        const row = this.db.prepare("SELECT state FROM canvas_text_documents WHERE project_id = ? AND target_key = ?").get(id, textKey(target)) as { state: Uint8Array } | undefined;
        const doc = loadTextDocument(row?.state, text);
        try {
            if (doc.getText("text").toString() !== text) replaceText(doc, text);
            const state = Y.encodeStateAsUpdate(doc);
            const documentId = this.saveCanvasText(id, target, state);
            return { projectId: id, target, documentId, text, revision: Number(project.revision || 0), state: Buffer.from(state).toString("base64"), stateVector: Buffer.from(Y.encodeStateVector(doc)).toString("base64") };
        } finally { doc.destroy(); }
    }

    private saveCanvasText(id: string, target: CanvasTextTarget, state: Uint8Array) {
        const row = this.db.prepare("INSERT INTO canvas_text_documents (project_id, target_key, state, document_id) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, target_key) DO UPDATE SET state = excluded.state RETURNING document_id").get(id, textKey(target), state, crypto.randomUUID()) as { document_id: string };
        return row.document_id;
    }

    private applyCanvasTextOperation(id: string, project: Record<string, unknown>, operation: CanvasOperation): CanvasOperation {
        const target = textTargetSchema.parse(operation.target);
        const current = readText(project, target);
        const row = this.db.prepare("SELECT state, document_id FROM canvas_text_documents WHERE project_id = ? AND target_key = ?").get(id, textKey(target)) as { state: Uint8Array; document_id: string } | undefined;
        if (!row || row.document_id !== operation.documentId) throw collaborationError("TEXT_DOCUMENT_REPLACED", "文本对象已被替换，请保留旧草稿并重新读取目标");
        const doc = loadTextDocument(row.state, current);
        try {
            if (doc.getText("text").toString() !== current) replaceText(doc, current);
            const before = Y.encodeStateVector(doc);
            if (operation.type === "text_replace") {
                if (typeof operation.expectedText !== "string" || typeof operation.text !== "string") throw new Error("条件替换必须提供原文和新文本");
                if (current !== operation.expectedText) throw collaborationError("TEXT_CONFLICT", "原文已变化，改写结果需作为建议保留，不能覆盖当前文本");
                replaceText(doc, operation.text);
            } else {
                if (typeof operation.update !== "string" || !operation.update) throw new Error("缺少 Yjs 文本增量");
                Y.applyUpdate(doc, Buffer.from(operation.update, "base64"));
            }
            if ([...doc.share.keys()].some((key) => key !== "text") || doc.getText("text").toDelta().some((item: { insert?: unknown }) => typeof item.insert !== "string")) throw new Error("协作文本只允许纯文字增量");
            this.saveCanvasText(id, target, Y.encodeStateAsUpdate(doc));
            return { ...textOperation(target, doc.getText("text").toString(), project), textUpdate: { target, documentId: row.document_id, update: Buffer.from(Y.encodeStateAsUpdate(doc, before)).toString("base64") } };
        } finally { doc.destroy(); }
    }

    listCanvasTextSuggestions(id: string, input?: unknown): CanvasTextSuggestion[] {
        if (this.getCanvasProjectRevision(id) === null) throw new Error(`画布不存在: ${id}`);
        const target = input === undefined ? undefined : textTargetSchema.parse(input);
        const rows = (target
            ? this.db.prepare("SELECT data_json FROM canvas_text_suggestions WHERE project_id = ? AND target_key = ?").all(id, textKey(target))
            : this.db.prepare("SELECT data_json FROM canvas_text_suggestions WHERE project_id = ?").all(id)) as Array<{ data_json: string }>;
        return rows.map((row) => JSON.parse(row.data_json) as CanvasTextSuggestion).sort((a, b) => b.revision - a.revision);
    }

    private applyTextSuggestion(id: string, project: Record<string, unknown>, operation: CanvasOperation): CanvasOperation {
        let suggestion: CanvasTextSuggestion;
        let canonical: CanvasOperation = { type: "text_suggestion" };
        if (operation.type === "save_text_suggestion") {
            const input = textSuggestionInputSchema.parse(operation.suggestion);
            const existing = this.db.prepare("SELECT data_json FROM canvas_text_suggestions WHERE project_id = ? AND id = ?").get(id, input.id) as { data_json: string } | undefined;
            if (existing) {
                const saved = JSON.parse(existing.data_json) as CanvasTextSuggestion;
                if (commandFingerprint(textSuggestionInputSchema.parse(saved)) !== commandFingerprint(input)) throw collaborationError("OPERATION_ID_REUSED", "候选 ID 已用于不同内容");
                return { ...canonical, textSuggestion: saved };
            }
            // 生成途中目标可能被删除；仍保存返回结果，但绝不自动写入新建的同 ID 目标。
            suggestion = { ...input, status: "pending", revision: Number(project.revision || 0) + 1 };
        } else {
            const row = this.db.prepare("SELECT data_json FROM canvas_text_suggestions WHERE project_id = ? AND id = ?").get(id, String(operation.id || "")) as { data_json: string } | undefined;
            if (!row) throw new Error("找不到改写候选");
            suggestion = JSON.parse(row.data_json) as CanvasTextSuggestion;
            if (operation.action !== "apply" && operation.action !== "dismiss") throw new Error("候选操作必须为 apply 或 dismiss");
            if (suggestion.status !== "pending") throw collaborationError("TEXT_SUGGESTION_RESOLVED", "候选已被处理，请同步最新状态");
            if (operation.action === "apply") {
                if (operation.documentId !== suggestion.documentId) throw collaborationError("TEXT_DOCUMENT_REPLACED", "候选属于旧文本对象，不能应用到重建的目标");
                canonical = this.applyCanvasTextOperation(id, project, { type: "text_replace", target: suggestion.target, documentId: suggestion.documentId, expectedText: operation.expectedText, text: suggestion.text });
            }
            suggestion = { ...suggestion, status: operation.action === "apply" ? "applied" : "dismissed", revision: Number(project.revision || 0) + 1 };
        }
        this.db.prepare("INSERT INTO canvas_text_suggestions (project_id, id, target_key, data_json) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, id) DO UPDATE SET data_json = excluded.data_json")
            .run(id, suggestion.id, textKey(suggestion.target), JSON.stringify(suggestion));
        return { ...canonical, textSuggestion: suggestion };
    }

    private restoreH3OutputOperation(projectId: string, project: Record<string, unknown>, operation: CanvasOperation): CanvasOperation {
        const nodeId = String(operation.nodeId || "");
        const segmentId = String(operation.segmentId || "");
        const requestedKey = String(operation.storageKey || "");
        const log = operation.generationLogId ? this.getGenerationLog(String(operation.generationLogId)) : null;
        if (log && (log.projectId !== projectId || log.nodeId !== nodeId || (log.segmentId && log.segmentId !== segmentId) || log.status !== "success"))
            throw new Error("历史输出不属于当前 H3 节点、Clip 或未成功");
        const logUsable = Boolean(log);
        // 没有可用日志时仍可切换：H3 节点自己留存的结果（clip.results[]）是画布内生成/恢复的成品清单，
        // 生成日志被裁剪、或画布直接生成时只有这里还留着；下面按 storageKey 从本 Clip 的留存里定位。
        if (!logUsable && !requestedKey) throw new Error("历史输出不属于当前 H3 节点");
        const node = (Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : []).find((item) => String(item.id) === nodeId);
        if (!isH3CanvasNode(node)) throw new Error("找不到目标 H3 节点");
        const segment = (Array.isArray(recordOf(node!.metadata).segments) ? recordOf(node!.metadata).segments as Array<Record<string, unknown>> : []).find((item) => String(item.id) === segmentId);
        if (!segment) throw new Error("找不到目标 Clip");
        if(segment.archived===true)throw Error("段已归档，只读；请先取消归档："+segmentId);
        const settings = recordOf(operation.settings);
        if (Object.keys(settings).some((key) => key === "id" || H3_RUNTIME_SEGMENT_FIELDS.includes(key as typeof H3_RUNTIME_SEGMENT_FIELDS[number]))) throw new Error("历史参数包含后台运行字段");
        let storageKey = "";
        let mimeType = "video/mp4";
        let generationLogId = logUsable ? log!.id : "";
        let taskId = logUsable ? log!.runtimeTaskId : undefined;
        if (logUsable) {
            const output = log!.outputs.find((item) => (!requestedKey || item.storageKey === requestedKey) && String(item.mimeType || "video/mp4").startsWith("video/"));
            storageKey = String(output?.storageKey || "");
            mimeType = String(output?.mimeType || "video/mp4");
        } else {
            const matches = (Array.isArray(segment.results) ? segment.results as Array<Record<string, unknown>> : [])
                .filter((item) => String(item.storageKey || "") === requestedKey
                    && (!operation.generationLogId || item.generationLogId === operation.generationLogId)
                    && (String(item.mimeType || "video/").startsWith("video/") || requestedKey.startsWith("video:")));
            if (matches.length !== 1) throw new Error("历史输出不属于当前 H3 节点，或缺少唯一版本凭证");
            const [kept] = matches;
            taskId = String(kept.taskId || "");
            storageKey = String(kept.storageKey);
            mimeType = String(kept.mimeType || "video/mp4");
            generationLogId = String(kept.generationLogId || "");
        }
        const media = storageKey ? this.getMediaFile(storageKey) : null;
        if (!media || !fs.existsSync(media.filePath)) throw new Error("历史输出媒体已丢失，不能还原");
        return { type: "update_h3_segment", nodeId, segmentId, patch: {
            ...withH3ParameterEdits(segment, settings),
            ...(typeof settings.prompt === "string" && settings.prompt !== segment.prompt ? { storyboardPromptCues: settings.storyboardPromptCues ?? [] } : {}),
            ...restoredH3Output(segment, { storageKey, mimeType,
                ...(generationLogId ? { generationLogId } : {}), ...(taskId ? { taskId } : {}) }),
        } };
    }

    readCanvasChanges(id: string, afterRevision: number) {
        return withProjectRead(this.db, () => {
            const revision = this.getCanvasProjectRevision(id);
            if (revision === null) throw new Error(`画布不存在: ${id}`);
            const commits = this.canvasCommitsSince(id, afterRevision, revision);
            if (commits) return { projectId: id, revision, reset: false, commits };
            const project = this.getCanvasProject(id);
            if (!project) throw new Error(`画布不存在: ${id}`);
            return { projectId: id, revision, reset: true, commits: [], project };
        });
    }

    /** null is a gap, [] means caught up. Only public reset responses need a snapshot. */
    private canvasCommitsSince(id: string, afterRevision: number, revision: number): CanvasCommit[] | null {
        if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) throw new Error("afterRevision 必须为非负整数");
        const rows = this.db.prepare("SELECT * FROM canvas_operation_batches WHERE project_id = ? AND revision > ? ORDER BY revision").all(id, afterRevision) as Array<Record<string, unknown>>;
        if (rows.length !== revision - afterRevision || rows.some((row, i) => Number(row.base_revision) !== afterRevision + i || Number(row.revision) !== afterRevision + i + 1)) return null;
        return rows.map((row) => ({ projectId: id, operationId: String(row.operation_id), baseRevision: Number(row.base_revision), revision: Number(row.revision), source: JSON.parse(String(row.source_json)), operations: decodeStoredJson(row.operations_json), operationResults: decodeStoredJson(row.results_json), updatedAt: String(row.created_at) }));
    }

    private canvasProjectAt(id: string, revision: number): CanvasProject {
        return reconstructCanvasHistory(this.db, id, revision) as CanvasProject;
    }

    getCanvasOperationReceipt(id: string, operationId: string): { committed: boolean; revision?: number; snapshotAvailable?: boolean } {
        const row = this.db.prepare("SELECT r.committed_revision AS revision, b.operation_id AS batchId FROM canvas_command_receipts r LEFT JOIN canvas_operation_batches b ON b.operation_id = r.operation_id WHERE r.project_id = ? AND r.operation_id = ?")
            .get(id, operationId) as { revision: number; batchId: string | null } | undefined;
        return row ? { committed: true, revision: Number(row.revision), snapshotAvailable: Boolean(row.batchId) } : { committed: false };
    }

    prepareMcpCommand(input: { operationId: string; tool: string; targetId: string; projectId?: string; request: unknown; payload: Record<string, unknown>; receipt: Record<string, unknown> }): McpCommandReceipt {
        const requestHash = commandFingerprint({ tool: input.tool, targetId: input.targetId, request: input.request });
        const current = this.db.prepare("SELECT * FROM mcp_command_receipts WHERE operation_id = ?").get(input.operationId) as Record<string, unknown> | undefined;
        if (current) {
            if (current.tool !== input.tool || current.target_id !== input.targetId || current.request_hash !== requestHash || (current.project_id || null) !== (input.projectId || null)) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于不同工具、目标或请求");
            return this.mapMcpCommandReceipt(current);
        }
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const raced = this.db.prepare("SELECT * FROM mcp_command_receipts WHERE operation_id = ?").get(input.operationId) as Record<string, unknown> | undefined;
            if (raced) {
                if (raced.tool !== input.tool || raced.target_id !== input.targetId || raced.request_hash !== requestHash || (raced.project_id || null) !== (input.projectId || null)) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于不同工具、目标或请求");
                this.db.exec("COMMIT");
                return this.mapMcpCommandReceipt(raced);
            }
            if (this.db.prepare("SELECT 1 FROM canvas_command_receipts WHERE operation_id = ? UNION SELECT 1 FROM canvas_operation_batches WHERE operation_id = ?").get(input.operationId, input.operationId))
                throw collaborationError("OPERATION_ID_REUSED", "operationId 已被画布操作使用；请生成新的稳定 ID");
            this.db.prepare("INSERT INTO mcp_command_receipts (operation_id, tool, target_id, project_id, request_hash, status, payload_json, receipt_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?)")
                .run(input.operationId, input.tool, input.targetId, input.projectId || null, requestHash, JSON.stringify(input.payload), JSON.stringify(input.receipt), now, now);
            this.db.exec("COMMIT");
            return { operationId: input.operationId, tool: input.tool, targetId: input.targetId, status: "prepared", requestHash, receipt: input.receipt, payload: input.payload };
        } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    }

    updatePreparedMcpCommand(input: { operationId: string; tool: string; targetId: string; projectId?: string; request: unknown; payload: Record<string, unknown>; receipt: Record<string, unknown> }): McpCommandReceipt {
        const requestHash = commandFingerprint({ tool: input.tool, targetId: input.targetId, request: input.request });
        const result = this.db.prepare("UPDATE mcp_command_receipts SET payload_json = ?, receipt_json = ?, updated_at = ? WHERE operation_id = ? AND tool = ? AND target_id = ? AND project_id IS ? AND request_hash = ? AND status = 'prepared'")
            .run(JSON.stringify(input.payload), JSON.stringify(input.receipt), new Date().toISOString(), input.operationId, input.tool, input.targetId, input.projectId || null, requestHash);
        if (Number(result.changes || 0) !== 1) throw collaborationError("MCP_COMMAND_NOT_PREPARED", "MCP 命令不再处于可更新的准备状态");
        const updated = this.getMcpCommandReceipt(input.operationId, { tool: input.tool, targetId: input.targetId, projectId: input.projectId, request: input.request });
        if (!updated) throw collaborationError("MCP_COMMAND_NOT_PREPARED", "MCP 命令准备回执已丢失");
        return updated;
    }

    getMcpCommandReceipt(operationId: string, identity?: { tool: string; targetId: string; request: unknown; projectId?: string }): McpCommandReceipt | null {
        const row = this.db.prepare("SELECT * FROM mcp_command_receipts WHERE operation_id = ?").get(operationId) as Record<string, unknown> | undefined;
        if (!row) {
            const legacy = this.db.prepare("SELECT project_id, committed_revision, request_hash FROM canvas_command_receipts WHERE operation_id = ?").get(operationId) as { project_id: string; committed_revision: number; request_hash: string } | undefined;
            if (!legacy) return null;
            if (identity) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于非 v2 命令；请使用新的稳定 ID");
            return { operationId, tool: "canvas_ops", targetId: legacy.project_id, status: "committed", requestHash: legacy.request_hash, committedRevision: Number(legacy.committed_revision), snapshotAvailable: this.getCanvasOperationReceipt(legacy.project_id, operationId).snapshotAvailable, receipt: { ok: true, committed: true, operationId, projectId: legacy.project_id, revision: Number(legacy.committed_revision), snapshotAvailable: this.getCanvasOperationReceipt(legacy.project_id, operationId).snapshotAvailable, replayed: true } };
        }
        if (identity) {
            const requestHash = commandFingerprint({ tool: identity.tool, targetId: identity.targetId, request: identity.request });
            if (row.tool !== identity.tool || row.target_id !== identity.targetId || row.request_hash !== requestHash || (row.project_id || null) !== (identity.projectId || null)) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于不同工具、目标或请求");
        }
        return this.mapMcpCommandReceipt(row);
    }

    listPreparedMcpCommands(tool?: string): McpCommandReceipt[] {
        const rows = tool
            ? this.db.prepare("SELECT * FROM mcp_command_receipts WHERE status='prepared' AND payload_json IS NOT NULL AND tool=? ORDER BY created_at, operation_id").all(tool)
            : this.db.prepare("SELECT * FROM mcp_command_receipts WHERE status='prepared' AND payload_json IS NOT NULL ORDER BY created_at, operation_id").all();
        return rows.map(row => this.mapMcpCommandReceipt(row as Record<string, unknown>));
    }

    updatePreparedMcpCommandReceipt(operationId: string, receipt: Record<string, unknown>) {
        this.db.prepare("UPDATE mcp_command_receipts SET receipt_json=?, updated_at=? WHERE operation_id=? AND status='prepared'")
            .run(JSON.stringify(receipt), new Date().toISOString(), operationId);
        return this.getMcpCommandReceipt(operationId);
    }

    rejectMcpCommand(operationId: string, code: string, message: string) {
        this.db.prepare("UPDATE mcp_command_receipts SET status = 'rejected', payload_json = NULL, error_json = ?, updated_at = ? WHERE operation_id = ? AND status = 'prepared'")
            .run(JSON.stringify({ code, message }), new Date().toISOString(), operationId);
        return this.getMcpCommandReceipt(operationId);
    }

    private mapMcpCommandReceipt(row: Record<string, unknown>): McpCommandReceipt {
        return {
            operationId: String(row.operation_id), tool: String(row.tool), targetId: row.target_id == null ? null : String(row.target_id),
            projectId: row.project_id == null ? null : String(row.project_id),
            status: String(row.status) as McpCommandReceipt["status"], requestHash: String(row.request_hash),
            ...(row.committed_revision == null ? {} : { committedRevision: Number(row.committed_revision), snapshotAvailable: this.getCanvasOperationReceipt(String(row.project_id || ""), String(row.operation_id)).snapshotAvailable }),
            ...(typeof row.receipt_json === "string" ? { receipt: JSON.parse(row.receipt_json) as Record<string, unknown> } : {}),
            ...(row.status === "prepared" && typeof row.payload_json === "string" ? { payload: JSON.parse(row.payload_json) as Record<string, unknown> } : {}),
            ...(typeof row.error_json === "string" ? { error: JSON.parse(row.error_json) as { code: string; message: string } } : {}),
        };
    }

    private completeMcpCommand(operationId: string, revision: number, operations: CanvasOperation[]) {
        const row = this.db.prepare("SELECT tool, target_id, receipt_json FROM mcp_command_receipts WHERE operation_id = ? AND status = 'prepared'").get(operationId) as { tool: string; target_id: string | null; receipt_json: string | null } | undefined;
        if (!row) return;
        const preview = row.receipt_json ? JSON.parse(row.receipt_json) as Record<string, unknown> : {};
        const taskIds = operations.filter(operation => operation.type === "run_generation" && operation.idempotencyKey).map(operation => String(operation.idempotencyKey));
        const receipt = { ...preview, ok: true, committed: true, operationId, replayed: false, ...(row.target_id ? { targetId: row.target_id } : {}), revision, ...(taskIds.length ? { taskIds } : {}), changesHash: commandFingerprint(operations) };
        this.db.prepare("UPDATE mcp_command_receipts SET status = 'committed', payload_json = NULL, receipt_json = ?, committed_revision = ?, updated_at = ? WHERE operation_id = ? AND status = 'prepared'")
            .run(JSON.stringify(receipt), revision, new Date().toISOString(), operationId);
    }

    listAssetsPage(options: { kind?: string; folderId?: string; dramaId?: string; keyword?: string; page?: number; pageSize?: number } = {}) {
        const clauses: string[] = [];
        const values: Array<string | number> = [];
        if (options.kind && options.kind !== "all") { clauses.push("kind = ?"); values.push(options.kind); }
        if (options.folderId) { clauses.push("folder_id = ?"); values.push(options.folderId); }
        if (options.dramaId) { clauses.push("drama_id = ?"); values.push(options.dramaId); }
        if (options.keyword?.trim()) {
            clauses.push("(instr(lower(title || ' ' || COALESCE(json_extract(data_json, '$.description'), '') || ' ' || COALESCE(json_extract(data_json, '$.content'), '') || ' ' || COALESCE(json_extract(data_json, '$.data.description'), '') || ' ' || COALESCE(json_extract(data_json, '$.data.content'), '')), lower(?)) > 0 OR EXISTS (SELECT 1 FROM canvas_nodes n WHERE n.project_id=json_extract(assets.metadata_json, '$.sharedAssetSource.sourceProjectId') AND n.node_id=json_extract(assets.metadata_json, '$.sharedAssetSource.sourceNodeId') AND instr(lower(COALESCE(json_extract(n.node_json, '$.metadata.characterDescription'), json_extract(n.node_json, '$.metadata.sceneDescription'), json_extract(n.node_json, '$.metadata.content'), '')), lower(?)) > 0))");
            values.push(options.keyword.trim(), options.keyword.trim());
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const page = Math.max(1, Math.floor(options.page || 1));
        const pageSize = Math.max(1, Math.floor(options.pageSize || 20));
        const offset = (page - 1) * pageSize;
        const allRows = this.db.prepare(`SELECT id, kind, title, metadata_json, tags_json, folder_id, drama_id, updated_at, created_at, length(COALESCE(json_extract(data_json, '$.content'), json_extract(data_json, '$.data.content'), '')) AS content_chars, (cover_url <> '') AS has_cover, COALESCE(json_extract(data_json, '$.storageKey'), json_extract(data_json, '$.assetRef.storageKey'), json_extract(data_json, '$.data.storageKey')) AS storage_key, COALESCE(json_extract(data_json, '$.mimeType'), json_extract(data_json, '$.assetRef.mimeType'), json_extract(data_json, '$.data.mimeType')) AS mime_type FROM assets ${where} ORDER BY updated_at DESC, id ASC`).all(...values) as Array<Record<string, unknown>>;
        const canonicalIds = canonicalSharedAssetIds(this, allRows.map(row => ({ id: String(row.id), kind: String(row.kind), createdAt: String(row.created_at || ""), metadata: JSON.parse(String(row.metadata_json || "{}")) })));
        const visibleRows = allRows.filter(row => canonicalIds.has(String(row.id)));
        const total = visibleRows.length;
        const rows = visibleRows.slice(offset, offset + pageSize);
        return { total, page, pageSize, items: rows.map(row => {
            const bound = JSON.parse(String(row.metadata_json || "{}"))?.sharedAssetSource;
            const asset = bound ? this.getAsset(String(row.id)) : null;
            if (asset) { row.content_chars = String(asset.data.content || "").length; row.has_cover = Boolean(asset.coverUrl); row.storage_key = asset.data.storageKey; row.mime_type = asset.data.mimeType; }
            return ({ id: String(row.id), kind: String(row.kind), title: String(row.title), tags: JSON.parse(String(row.tags_json || "[]")), folderId: row.folder_id == null ? null : String(row.folder_id), dramaId: row.drama_id == null ? null : String(row.drama_id), updatedAt: String(row.updated_at), hasContent: Number(row.content_chars) > 0, contentChars: Number(row.content_chars), hasCover: Number(row.has_cover) === 1, ...(row.storage_key ? { storageKey: String(row.storage_key) } : {}), ...(row.mime_type ? { mimeType: String(row.mime_type) } : {}) }); }) };
    }

    commitMcpAssetCommand(input: { operationId: string; tool: string; request: unknown; assets: Asset[] }): Record<string, unknown> {
        const targetId = "asset-library";
        const requestHash = commandFingerprint({ tool: input.tool, targetId, request: input.request });
        const commits: CanvasCommit[] = [];
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const row = this.db.prepare("SELECT * FROM mcp_command_receipts WHERE operation_id = ?").get(input.operationId) as Record<string, unknown> | undefined;
            if (!row || row.tool !== input.tool || row.target_id !== targetId || row.request_hash !== requestHash) throw collaborationError("OPERATION_ID_REUSED", "素材命令未预留或 operationId 属于其他请求");
            if (row.status === "committed") {
                const receipt = JSON.parse(String(row.receipt_json || "{}")) as Record<string, unknown>;
                this.db.exec("COMMIT");
                return { ...receipt, replayed: true };
            }
            if (row.status === "rejected") throw collaborationError(String((JSON.parse(String(row.error_json || "{}")) as Record<string, unknown>).code || "MCP_COMMAND_REJECTED"), String((JSON.parse(String(row.error_json || "{}")) as Record<string, unknown>).message || "素材命令已拒绝"));
            const frozenAssets = JSON.parse(String(row.payload_json || "{}")).assets;
            if (commandFingerprint(frozenAssets) !== commandFingerprint(input.assets)) throw collaborationError("OPERATION_ID_REUSED", "素材命令负载与 Backend 冻结内容不一致");
            const duplicateIds = input.assets.map(asset => asset.id).filter((id, index, all) => all.indexOf(id) !== index);
            if (duplicateIds.length) throw collaborationError("INVALID_INPUT", `批次内资产 ID 重复: ${[...new Set(duplicateIds)].join(", ")}`);
            const saved = input.assets.map(asset => this.upsertAsset(asset, { withinTransaction: true, deferredCommits: commits, canvasSource: (asset as Asset & { canvasSource?: AssetWriteCommand["canvasSource"] }).canvasSource }));
            const sharedAssets = saved.flatMap(asset => { const source = asset.metadata.sharedAssetSource as { sourceProjectId: string; sourceNodeId: string } | undefined; return source ? [{ assetId: asset.id, ...source, revision: this.getCanvasProjectRevision(source.sourceProjectId) }] : []; });
            const receipt = { ok: true, committed: true, operationId: input.operationId, replayed: false, count: saved.length, assetIds: saved.map(asset => asset.id), ...(sharedAssets.length ? { sharedAssets } : {}), changesHash: commandFingerprint(saved.map(asset => ({ id: asset.id, kind: asset.kind, title: asset.title, tags: asset.tags, updatedAt: asset.updatedAt }))) };
            this.db.prepare("UPDATE mcp_command_receipts SET status = 'committed', payload_json = NULL, receipt_json = ?, updated_at = ? WHERE operation_id = ?")
                .run(JSON.stringify(receipt), new Date().toISOString(), input.operationId);
            this.db.exec("COMMIT");
            for (const commit of commits) this.notifyCanvasCommit(commit);
            return receipt;
        } catch (error) {
            this.db.exec("ROLLBACK");
            const current = this.getMcpCommandReceipt(input.operationId);
            if (current?.status === "prepared" && current.tool === input.tool && current.targetId === targetId && current.requestHash === requestHash) this.rejectMcpCommand(input.operationId, "MCP_COMMAND_REJECTED", error instanceof Error ? error.message : String(error));
            throw error;
        }
    }

    private assertEmptySceneH3NodeCanBeDeleted(projectId: string, project: Record<string, unknown>, nodeId: string) {
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
        const node = nodes.find(item => String(item.id) === nodeId);
        if (!node || !isH3CanvasNode(node) || !node.metadata?.productionSceneId) return;
        const metadata = node.metadata as Record<string, any>;
        const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
        if (segments.length || metadata.content || metadata.storageKey || metadata.runtimeTaskId
            || ["queued", "loading", "generating", "awaiting_confirmation"].includes(String(metadata.status || ""))) {
            throw collaborationError("PRODUCTION_SCENE_NODE_OWNED", "该场次 H3 节点仍有 Clip、媒体或运行状态，不能作为空节点清理");
        }
        if ((Array.isArray(project.connections) ? project.connections as Array<Record<string, unknown>> : [])
            .some(connection => connection.fromNodeId === nodeId || connection.toNodeId === nodeId)) {
            throw collaborationError("PRODUCTION_SCENE_NODE_OWNED", "该场次 H3 节点仍有画布连接，不能清理");
        }
        if (this.listTasks({ projectId, nodeIds: [nodeId], limit: 1 }).length
            || this.listGenerationLogs({ projectId, nodeId, limit: 1 }).length) {
            throw collaborationError("PRODUCTION_SCENE_NODE_OWNED", "该场次 H3 节点仍有任务或生成历史，不能清理");
        }
        const productionRows = [
            ...this.db.prepare("SELECT p.draft_json, p.published_json FROM episode_productions p JOIN drama_episodes e ON e.id = p.episode_id WHERE e.canvas_id = ?").all(projectId),
            ...this.db.prepare("SELECT draft_json, published_json FROM canvas_productions WHERE project_id = ?").all(projectId),
            ...this.db.prepare("SELECT p.draft_json, p.published_json FROM scene_productions p JOIN drama_scene_canvases c ON c.scene_id = p.scene_id WHERE c.canvas_id = ?").all(projectId),
        ] as Array<{ draft_json: string; published_json?: string | null }>;
        for (const row of productionRows) for (const json of [row.draft_json, row.published_json].filter((value): value is string => Boolean(value))) {
            let production: Record<string, unknown>;
            try { production = JSON.parse(json) as Record<string, unknown>; } catch { continue; }
            const groups = Array.isArray(production.clipGroups) ? production.clipGroups as Array<Record<string, unknown>> : [];
            if (groups.some(group => String(group.nodeId || "") === nodeId)) {
                throw collaborationError("PRODUCTION_SCENE_NODE_OWNED", "仍有草稿或已发布 Clip 绑定此节点，不能清理");
            }
        }
    }

    applyCanvasProjectOperations(id: string, expectedRevision: number | undefined, inputOperations: CanvasOperation[], context?: CanvasCommandContext, response: "full" | "delta" = "full") {
        const beginSql = context?.withinTransaction ? "SAVEPOINT production_canvas_ops" : "BEGIN IMMEDIATE";
        const commitSql = context?.withinTransaction ? "RELEASE SAVEPOINT production_canvas_ops" : "COMMIT";
        const rollbackSql = context?.withinTransaction ? "ROLLBACK TO SAVEPOINT production_canvas_ops; RELEASE SAVEPOINT production_canvas_ops" : "ROLLBACK";
        const operationId = context?.operationId || crypto.randomUUID();
        const fingerprint = commandFingerprint({ id, expectedRevision, baseRevision: context?.baseRevision, operations: inputOperations });
        let commit: CanvasCommit;
        let derivedSyncError: string | undefined;
        const dependentCommits: CanvasCommit[] = [];
        this.db.exec(beginSql);
        try {
            if (context?.mcpCommand) {
                const identityHash = commandFingerprint({ tool: context.mcpCommand.tool, targetId: context.mcpCommand.targetId, request: context.mcpCommand.request });
                const frozen = this.db.prepare("SELECT tool, target_id, project_id, request_hash, status, payload_json FROM mcp_command_receipts WHERE operation_id = ?").get(operationId) as { tool: string; target_id: string; project_id: string | null; request_hash: string; status: string; payload_json: string | null } | undefined;
                if (!frozen || frozen.tool !== context.mcpCommand.tool || frozen.target_id !== context.mcpCommand.targetId || frozen.project_id !== id || frozen.request_hash !== identityHash || !["prepared", "committed"].includes(frozen.status)) throw collaborationError("MCP_COMMAND_MISMATCH", "MCP 冻结命令与画布提交不匹配");
                if (frozen.status === "prepared") {
                    const payload = JSON.parse(String(frozen.payload_json || "{}")) as Record<string, unknown>;
                    const frozenOperations = Array.isArray(payload.operations) ? payload.operations : [];
                    if (commandFingerprint(frozenOperations) !== commandFingerprint(inputOperations)) throw collaborationError("MCP_COMMAND_MISMATCH", "提交操作与 Backend 冻结操作不一致");
                    const frozenRevision = payload.baseRevision ?? payload.revision;
                    const submittedRevision = context.baseRevision ?? expectedRevision;
                    if (typeof frozenRevision === "number" && typeof submittedRevision === "number" && frozenRevision !== submittedRevision) throw collaborationError("MCP_COMMAND_MISMATCH", "提交版本与 Backend 冻结版本不一致");
                }
            }
            {
                const existing = this.db.prepare("SELECT r.project_id AS projectId, r.committed_revision AS revision, b.operations_json AS operationsJson, b.results_json AS resultsJson, r.request_hash AS requestHash FROM canvas_command_receipts r LEFT JOIN canvas_operation_batches b ON b.operation_id = r.operation_id WHERE r.operation_id = ?").get(operationId) as { projectId: string; revision: number; operationsJson: StoredJson | null; resultsJson: StoredJson | null; requestHash?: string } | undefined;
                if (existing) {
                    if (context?.mcpCommand) {
                        const commandHash = commandFingerprint({ tool: context.mcpCommand.tool, targetId: context.mcpCommand.targetId, request: context.mcpCommand.request });
                        const v2 = this.db.prepare("SELECT request_hash, status FROM mcp_command_receipts WHERE operation_id = ?").get(operationId) as { request_hash: string; status: string } | undefined;
                        if (!v2 || v2.status !== "committed" || v2.request_hash !== commandHash) throw collaborationError("OPERATION_ID_REUSED", "operationId 已由另一项画布事务提交，请不要复用");
                    }
                    if (existing.projectId !== id || existing.requestHash !== fingerprint) throw collaborationError("OPERATION_ID_REUSED", "operationId 已用于不同请求，请勿修改重试请求内容");
                    if (existing.operationsJson === null || existing.resultsJson === null) throw Object.assign(collaborationError("RECEIPT_UNAVAILABLE", "操作已提交，历史快照已清理；请读取最新画布确认同步"), { committed: true, revision: Number(existing.revision), snapshotAvailable: false });
                    // Recovery still checks the checkpoint and contiguous history. The
                    // timestamp must come from the original commit, not the current head.
                    const snapshot = this.canvasProjectAt(id, Number(existing.revision));
                    const project: CanvasProject = response === "delta" ? { id, updatedAt: snapshot.updatedAt } : snapshot;
                    this.db.exec(commitSql);
                    return { project, revision: Number(existing.revision), operationId, operationResults: decodeStoredJson<CanvasOperationResult[]>(existing.resultsJson), operations: decodeStoredJson<CanvasOperation[]>(existing.operationsJson), duplicated: true };
                }
                // Legacy batches without a request hash must never be executed again.
                if (this.db.prepare("SELECT 1 FROM canvas_operation_batches WHERE operation_id = ?").get(operationId)) throw collaborationError("OPERATION_ID_REUSED", "历史 operationId 缺少可核验的请求指纹，拒绝重新执行");
            }
            // A successful write invalidates the before-image immediately. Never
            // reuse a failed attempt's mutable nested header (e.g. referenceCatalog).
            const previousRows = readStoredProjectRows(this.db, id);
            let current = this.canvasProjectView(previousRows ? rawProjectFromStoredRows(previousRows) : null);
            if (!current) throw new Error(`画布不存在: ${id}`);
            if (context?.referenceSourceBefore) {
                const before = context.referenceSourceBefore;
                current = { ...current, nodes: (current.nodes as AssetNode[]).map(node => {
                    const ref=node.metadata?.sharedAssetReference;
                    if(!ref || ref.sourceProjectId!==before.sourceProjectId) return node;
                    if(!isSharedKind(node.type))return ref.sourceNodeId===before.sourceNodeId?resolveSharedAssetNode(node,before.node):node;
                    const proof=resolveExactSharedIdentity(this,{consumerOwner:{kind:"canvas",id:ref.sourceProjectId},kind:node.type,
                        dramaId:ref.dramaId,assetId:ref.assetId,sourceProjectId:ref.sourceProjectId,sourceNodeId:ref.sourceNodeId});
                    return proof.status==="resolved" && proof.canonical.sourceNodeId===before.sourceNodeId
                        ? resolveSharedAssetNode(node,before.node) : node;
                }) };
            }
            const currentRevision = Number(current.revision || 0);
            // Check only explicitly frozen plans, and only after a matching receipt
            // had the chance to replay. A preflight read alone cannot protect the
            // interval between preparing Clip edits and starting this transaction.
            if ((context?.strictRevision || context?.mcpCommand?.tool === "h3_update_clips") && expectedRevision !== currentRevision) {
                throw Object.assign(collaborationError("REVISION_CONFLICT", `画布版本冲突：期望 ${expectedRevision}，当前 ${currentRevision}`), { revision: currentRevision });
            }
            const operations = structuredClone(inputOperations);
            // Archiving freezes the episode's canvas for user-facing编辑; runtime write-backs
            // (task results, production projections) still land so in-flight work can finish.
            if (!context?.runtimeWrite) {
                const archived = this.archivedEpisodeForCanvas(id);
                if (archived) throw collaborationError("PRODUCTION_ARCHIVED", "该分集已归档，画布为只读；请先取消归档再编辑");
            }
            if (!operations.length || operations.some((operation) => !operation || typeof operation.type !== "string")) throw new Error("operations 必须为非空有效操作数组");
            // baseRevision is a cursor for recovering the caller's intended base, not a
            // global lock. Patch operations are applied to the transaction's latest snapshot
            // so independent paths merge and same-path writes resolve by commit order.
            const baseRevision = context?.baseRevision;
            if (baseRevision !== undefined && baseRevision > currentRevision) throw collaborationError("BASE_REVISION_AHEAD", "请求基线版本晚于当前画布版本");
            if (baseRevision !== undefined && (!Number.isSafeInteger(baseRevision) || baseRevision < 0)) throw new Error("afterRevision 必须为非负整数");
            // A move, title change or other live patch needs neither the old graph
            // nor every large compressed edit since its baseline. Load history
            // once, only when an entity is missing or a deletion needs fencing.
            let history: CanvasCommit[] | null | undefined;
            const commitsSinceBase = () => {
                if (history === undefined) history = baseRevision === undefined || baseRevision === currentRevision
                    ? [] : this.canvasCommitsSince(id, baseRevision, currentRevision);
                return history;
            };
            // Browser rename conflicts have an explicit keep/adopt UI. A request already
            // in flight must not overwrite a competing rename before that decision.
            if (context?.source?.kind === "browser" && baseRevision !== undefined && baseRevision < currentRevision
                && operations.some(operation => operation.type === "update_project" && Object.hasOwn(operation.patch ?? {}, "title"))) {
                const changes = commitsSinceBase();
                if (!changes || changes.some(commit => commit.source.clientId !== context.source?.clientId
                    && commit.operations.some(operation => operation.type === "update_project" && Object.hasOwn(operation.patch ?? {}, "title")))) {
                    throw Object.assign(collaborationError("FIELD_CONFLICT", "画布标题已被其他窗口修改，请选择保留本地或采用远端标题"),
                        { project: current, revision: currentRevision, conflictTargets: ["project/title"] });
                }
            }
            let addedSinceBase: Set<string> | undefined;
            const project = current as CanvasProject;
            const assetBefore = structuredClone(current);
            const sourceAssetsBefore = this.listSharedAssetRecordsForProject(id);
            const formalImageNodes = !context?.runtimeWrite ? (project.nodes as Record<string, any>[] || []).filter(node => node.metadata?.productionImageInput) : [];
            const formalSourceIds = new Set(formalImageNodes.map(node => node.metadata.productionImageInput.sourceNodeId));
            const imageInputBaseline = formalImageNodes.length ? structuredClone({
                nodes: formalImageNodes.map(node => ({ id: node.id, metadata: { productionImageInput: node.metadata.productionImageInput } })),
                connections: (project.connections as Record<string, any>[] || []).filter(edge => formalSourceIds.has(edge.toNodeId)),
            }) : undefined;
            const scriptBaseline = !context?.runtimeWrite && context?.source?.clientId !== "production:scripts" ? { nodes: structuredClone((Array.isArray(project.nodes) ? project.nodes as Record<string, any>[] : []).filter(node => node.metadata?.productionScriptId)) } : undefined;
            const entityBaseline = !["production:scripts", "production:layout"].includes(String(context?.source?.clientId || "")) ? { nodes: structuredClone((Array.isArray(project.nodes) ? project.nodes as Record<string, any>[] : []).filter(node => node.metadata?.productionEntity)) } : undefined;
            // 六段完整性闸启用条件（堵摘要覆盖正式段的直写路径）：仅在非 runtimeWrite 的人工直写路径开启。
            // 编译应用/系统写入 = runtimeWrite（布局/投影/set-clip-prompt/adopt/syncClips/任务收口等，
            // clientId 含 production:*、episode-production、system:*、task:*），其提示词正文由投影侧保证，
            // 且 set_director_clip_prompt 写回点另有同判据校验；这些路径不经此闸。
            // 人工直写 = 无 runtimeWrite（前端手动保存、画布直写 ops、MCP、pipeline HTTP 自调用），
            // 并在 applyCanvasProjectOperations 内按「旧正文六段式 ∨ 有投影 ∨ promptCustom」细分启用。
            // 草稿自由文本段（无投影、旧正文非六段、未标 promptCustom）不受影响。
            const sixSectionGate = !context?.runtimeWrite;
            const checkpoint = this.db.prepare("SELECT 1 FROM canvas_collaboration_checkpoints WHERE project_id = ?").get(id);
            if (!checkpoint) {
                this.db.prepare("INSERT INTO canvas_collaboration_checkpoints (project_id, revision, data_json) VALUES (?, ?, ?)").run(id, currentRevision, JSON.stringify(current));
            }
            const committedOperations: CanvasOperation[] = [];
            const lifecycleResults: CanvasOperationResult[] = [];
            // A live patch needs no old object image. A missing target (even after
            // a delete in this same batch) or a stale delete needs the exact base.
            let baseNodes: AssetNode[] | undefined;
            const historicalNodes = (): AssetNode[] => {
                if (baseNodes) return baseNodes;
                if (checkpoint && baseRevision !== undefined && commitsSinceBase()) {
                    try {
                        const nodes = this.canvasProjectAt(id, baseRevision).nodes;
                        if (Array.isArray(nodes)) return baseNodes = nodes as AssetNode[];
                    } catch { /* Report unavailable history only if an object image is required. */ }
                }
                return baseNodes = [];
            };
            const operationResults = operations.flatMap((operation, index) => {
                if (!context?.runtimeWrite) operations[index] = operation = normalizeEntityNodeOperation(project, operation);
                if (operation.type === "update_node" && !(project.nodes as AssetNode[]).some(node => node.id === operation.id)) {
                    const historical = historicalNodes().find(node => node.id === operation.id);
                    if (!historical) throw Object.assign(collaborationError("BASE_HISTORY_UNAVAILABLE", `节点 ${operation.id} 已删除，且无法从请求基线恢复；本地草稿已保留`), { project: current, revision: currentRevision, conflictTargets: [String(operation.id)] });
                    // A stale edit after a delete is an explicit later write. Restore only
                    // the deleted object image; its former connections remain separately deleted.
                    const restore: CanvasOperation = { type: "add_node", id: historical.id, nodeType: historical.type, title: historical.title,
                        position: structuredClone(historical.position), width: historical.width, height: historical.height,
                        metadata: structuredClone(historical.metadata || {}) };
                    const restored = applyCanvasProjectOperations(project, [restore]);
                    committedOperations.push(restore);
                    lifecycleResults.push(...restored);
                }
                if (operation.type === "update_h3_segment") {
                    const nodeId = String(operation.nodeId || ""), segmentId = String(operation.segmentId || "");
                    let liveNode = (project.nodes as AssetNode[]).find(node => node.id === nodeId);
                    if (!liveNode) {
                        const historicalNode = historicalNodes().find(node => node.id === nodeId);
                        if (!historicalNode) throw Object.assign(collaborationError("BASE_HISTORY_UNAVAILABLE", `H3 节点 ${nodeId} 已删除，且无法从请求基线恢复；本地草稿已保留`), { project: current, revision: currentRevision, conflictTargets: [nodeId] });
                        const restore: CanvasOperation = { type: "add_node", id: historicalNode.id, nodeType: historicalNode.type, title: historicalNode.title,
                            position: structuredClone(historicalNode.position), width: historicalNode.width, height: historicalNode.height,
                            metadata: structuredClone(historicalNode.metadata || {}) };
                        lifecycleResults.push(...applyCanvasProjectOperations(project, [restore]));
                        committedOperations.push(restore);
                        liveNode = (project.nodes as AssetNode[]).find(node => node.id === nodeId);
                    }
                    const liveSegments = Array.isArray(liveNode?.metadata?.segments) ? liveNode!.metadata!.segments as Array<Record<string, unknown>> : [];
                    if (!liveSegments.some(segment => String(segment.id || "") === segmentId)) {
                        const oldNode = historicalNodes().find(node => node.id === nodeId);
                        const oldSegments = Array.isArray(oldNode?.metadata?.segments) ? oldNode!.metadata!.segments as Array<Record<string, unknown>> : [];
                        const historicalIndex = oldSegments.findIndex(segment => String(segment.id || "") === segmentId);
                        const historical = oldSegments[historicalIndex];
                        if (!historical) throw Object.assign(collaborationError("BASE_HISTORY_UNAVAILABLE", `Clip ${segmentId} 已删除，且无法从请求基线恢复；本地草稿已保留`), { project: current, revision: currentRevision, conflictTargets: [`${nodeId}:${segmentId}`] });
                        let insertAt = -1;
                        for (let index = historicalIndex - 1; index >= 0 && insertAt < 0; index--) {
                            const preceding = liveSegments.findIndex(segment => String(segment.id || "") === String(oldSegments[index].id || ""));
                            if (preceding >= 0) insertAt = preceding + 1;
                        }
                        if (insertAt < 0) for (let index = historicalIndex + 1; index < oldSegments.length; index++) {
                            const following = liveSegments.findIndex(segment => String(segment.id || "") === String(oldSegments[index].id || ""));
                            if (following >= 0) { insertAt = following; break; }
                        }
                        const restoredSegments = [...liveSegments];
                        restoredSegments.splice(insertAt < 0 ? restoredSegments.length : insertAt, 0, structuredClone(historical));
                        const restore: CanvasOperation = { type: "replace_h3_segments", nodeId, segments: restoredSegments };
                        lifecycleResults.push(...applyCanvasProjectOperations(project, [restore]));
                        committedOperations.push(restore);
                    }
                }
                if ((operation.type === "delete_node" || operation.type === "delete_h3_segment") && baseRevision !== undefined && baseRevision < currentRevision) {
                    const intervening = commitsSinceBase();
                    if (!intervening) throw Object.assign(collaborationError("BASE_HISTORY_UNAVAILABLE", "删除目标的生命周期历史已压缩；请保留草稿并读取当前目标后重试"), { project: current, revision: currentRevision });
                    addedSinceBase ??= addedNodeIds(intervening);
                    if (operation.type === "delete_node") {
                        // Preserve independently valid deletes, and persist/broadcast
                        // only the filtered operation so replay cannot touch new nodes.
                        const ids = Array.isArray(operation.ids) ? operation.ids.map(String) : [String(operation.id || "")];
                        const remaining = ids.filter(nodeId => !addedSinceBase!.has(nodeId));
                        if (remaining.length !== ids.length) {
                            if (!remaining.length) return [];
                            operation.ids = remaining;
                            delete operation.id;
                        }
                    } else {
                        const nodeId = String(operation.nodeId || ""), segmentId = String(operation.segmentId || "");
                        if (addedSinceBase.has(nodeId) || clipRecreated(intervening, nodeId, segmentId)) return [];
                    }
                }
                const previousNode = (project.nodes as AssetNode[]).find(node => node.id === String(operation.id || operation.nodeId || ""));
                const previousNodeSnapshot = previousNode ? structuredClone(previousNode) : undefined;
                validateAssetOperation(this, id, project, operation, context);
                normalizeAssetInsertion(this, operation);
                if (!context?.runtimeWrite) {
                    const node = (Array.isArray(project.nodes) ? project.nodes as Record<string, any>[] : []).find(item => item.id === (operation.id || operation.nodeId));
                    const metadata = operation.metadata as Record<string, unknown> | undefined;
                    const patched = (operation.patch as Record<string, any> | undefined)?.metadata;
                    const layoutKeys = ["productionLayoutUnitId", "productionLayoutBounds", "productionEntity"];
                    for (const change of [metadata, patched].filter(Boolean)) for (const key of layoutKeys) {
                        if (Object.hasOwn(change, key) && commandFingerprint(change[key]) !== commandFingerprint(node?.metadata?.[key] ?? null)) throw new Error("制作布局标识由 Backend 管理");
                    }
                    if ((operation.metadataDelete as string[] || []).some(key => layoutKeys.includes(key))) throw new Error("制作布局标识不能直接删除");
                    for (const change of [metadata, patched].filter(Boolean)) for (const field of ["productionImageInput", "productionImageProjection", "canvasReferenceNodeIds"]) if (Object.hasOwn(change, field) && commandFingerprint(change[field]) !== commandFingerprint(node?.metadata?.[field] || null)) throw new Error("正式图片输入清单与导演基线由 Backend 登记，不能直接修改");
                    if ((operation.metadataDelete as string[] || []).includes("productionImageInput")) throw new Error("正式图片输入清单不能直接删除");
                    if (metadata?.sharedAssetOrigin && commandFingerprint(metadata.sharedAssetOrigin) !== commandFingerprint(node?.metadata?.sharedAssetOrigin || null)) throw new Error("共享资产来源由 Backend 登记，不能直接修改");
                    if (node?.metadata?.sharedAssetOrigin && operation.type === "update_node") {
                        const protectedKeys = ["content", "storageKey", "sharedAssetOrigin", "characterImages", "characterPrimaryIndex", "sceneImages", "resultStorageKey", "imageResults"];
                        if (protectedKeys.some(key => metadata && Object.hasOwn(metadata, key) && commandFingerprint(metadata[key]) !== commandFingerprint(node.metadata[key] ?? null)) ||
                            (operation.metadataDelete as string[] || []).some(key => protectedKeys.includes(key)) || Object.keys(operation.patch as object || {}).some(key => ["content", "type", "metadata", "storageKey"].includes(key))) throw new Error("共享引用内容只在资产画布编辑，请查看源资产");
                    }
                }
                if (operation.type === "text_suggestion") throw new Error("text_suggestion 是服务端回执，不能直接提交");
                // 文本增量与候选通知必须由本次事务计算，不能信任客户端夹带的回执字段。
                delete operation.textUpdate;
                delete operation.textUpdates;
                delete operation.textSuggestion;
                const isSuggestion = operation.type === "save_text_suggestion" || operation.type === "resolve_text_suggestion";
                const isText = isSuggestion || operation.type === "text_update" || operation.type === "text_replace";
                if (!context?.runtimeWrite && operation.type === "delete_node") {
                    const nodeIds = Array.isArray(operation.ids) ? operation.ids.map(String) : [String(operation.id || "")];
                    for (const nodeId of nodeIds) this.assertEmptySceneH3NodeCanBeDeleted(id, project, nodeId);
                }
                if (operation.type === "restore_h3_output") operations[index] = this.restoreH3OutputOperation(id, project, operation);
                if (isSuggestion) operations[index] = this.applyTextSuggestion(id, project, operation);
                else if (isText) operations[index] = this.applyCanvasTextOperation(id, project, operation);
                if (!context?.runtimeWrite && operation.type !== "restore_h3_output") prepareClientCanvasOperation(project, operations[index]);
                const derivedOperations: CanvasOperation[] = [];
                const result = applyCanvasProjectOperations(project, [operations[index]], { derivedOperations, sixSectionGate, protectedPictureBindingIds: context?.protectedPictureBindingIds, archivedBoundaryEdit: context?.runtimeWrite === true && context.archivedBoundaryEdit === true, trackDraftReferenceEdits: !context?.runtimeWrite && operation.type !== "restore_h3_output" });
                committedOperations.push(operations[index], ...derivedOperations);
                committedOperations.push(...captureAssetEdits(this, project, operations[index], { ...context, operationId, deferredCommits: dependentCommits }, previousNodeSnapshot));
                if (!isText) {
                    // 每一步删除后立即清理；同批 delete + add 同 ID 也必须得到新文本身份。
                    if (["delete_node", "delete_h3_segment", "replace_h3_segments"].includes(operation.type) || (operation.type === "update_node" && (["segments", "texts"].some((key) => Object.hasOwn(operation.metadata as object || {}, key) || (operation.metadataDelete as string[] || []).includes(key)) || Object.hasOwn(operation.patch as object || {}, "type")))) {
                        const documents = this.db.prepare("SELECT target_key FROM canvas_text_documents WHERE project_id = ?").all(id) as Array<{ target_key: string }>;
                        for (const { target_key } of documents) {
                            const [nodeId, segmentId, field, textItemId] = JSON.parse(target_key);
                            try { readText(project, { nodeId: nodeId || undefined, segmentId: segmentId || undefined, field, textItemId }); }
                            catch { this.db.prepare("DELETE FROM canvas_text_documents WHERE project_id = ? AND target_key = ?").run(id, target_key); }
                        }
                    }
                    const textUpdates = editedTextTargets(operations[index], project).flatMap((target) => {
                        const row = this.db.prepare("SELECT state FROM canvas_text_documents WHERE project_id = ? AND target_key = ?").get(id, textKey(target)) as { state: Uint8Array } | undefined;
                        if (!row) return [];
                        const doc = loadTextDocument(row.state, "");
                        try {
                            const before = Y.encodeStateVector(doc);
                            replaceText(doc, readText(project, target));
                            const documentId = this.saveCanvasText(id, target, Y.encodeStateAsUpdate(doc));
                            return [{ target, documentId, update: Buffer.from(Y.encodeStateAsUpdate(doc, before)).toString("base64") }];
                        } finally { doc.destroy(); }
                    });
                    if (textUpdates.length) operations[index].textUpdates = textUpdates;
                }
                return result;
            });
            operationResults.unshift(...lifecycleResults);
            if (context?.runtimeWrite && ["production:layout", "production:scripts", "episode-production"].includes(String(context.source?.clientId || ""))
                && operations.some(op => ["add_node", "add_h3_segment", "update_node", "update_h3_segment", "replace_h3_segments"].includes(op.type))) {
                for (const operation of handOffUnboundClipVideoModels(this, id, assetBefore, project)) {
                    operationResults.push(...applyCanvasProjectOperations(project, [operation]));
                    committedOperations.push(operation);
                }
            }
            // Collaborative text writes and accepted suggestions have now been lowered to real field edits.
            const editorialCheck = operations.some(operation => ["connect_nodes", "disconnect_nodes", "delete_connections", "delete_node", "update_h3_segment", "replace_h3_segments"].includes(operation.type) || operation.type === "update_node" && (operation.metadata || operation.metadataDelete));
            const editorialBefore = (!context?.runtimeWrite || context.referenceSourceBefore) && editorialCheck ? assetBefore : null;
            if (editorialBefore) {
                const defaults = this.canvasEditorDefaults(id);
                const oldNodes = new Map((editorialBefore.nodes as any[]).map(node => [node.id, node]));
                const stale: CanvasOperation[] = [];
                for (const node of project.nodes as any[]) {
                    const old = oldNodes.get(node.id);
                    if (!old) continue;
                    for (const segment of node.metadata?.segments || []) {
                        const previous = old.metadata?.segments?.find((previous: any) => previous.id === segment.id);
                        if (!previous?.resultStorageKey && !previous?.result) continue;
                        try { if (inputHash(effectiveTargetInput(editorialBefore, node.id, segment.id, defaults)) !== inputHash(effectiveTargetInput(project as CanvasProject, node.id, segment.id, defaults))) stale.push({ type: "update_h3_segment", nodeId: node.id, segmentId: segment.id, patch: { inputOutdated: true } }); }
                        catch { stale.push({ type: "update_h3_segment", nodeId: node.id, segmentId: segment.id, patch: { inputOutdated: true } }); }
                    }
                    if (old.metadata?.productionImageInput && old.metadata?.storageKey) {
                        try { if (inputHash(effectiveTargetInput(editorialBefore, node.id, undefined, defaults)) !== inputHash(effectiveTargetInput(project as CanvasProject, node.id, undefined, defaults))) stale.push({ type: "update_node", id: node.id, metadata: { inputOutdated: true } }); }
                        catch { stale.push({ type: "update_node", id: node.id, metadata: { inputOutdated: true } }); }
                    }
                }
                for (const operation of stale) { const result = applyCanvasProjectOperations(project, [operation]); committedOperations.push(operation); operationResults.push(...result); }
            }
            const entitySync = entityBaseline ? syncEntityNodeEdits(this, id, entityBaseline, project, { syncImageProjections: context?.source?.clientId !== "system:shared-library" }) : { updates: [], operations: [] };
            for (const operation of entitySync.operations) {
                const result = applyCanvasProjectOperations(project, [operation]);
                committedOperations.push(operation);
                operationResults.push(...result);
            }
            const productionUpdates = [...(scriptBaseline ? syncScriptNodeEdits(this, id, scriptBaseline, project) : []), ...entitySync.updates,
                ...syncH3ProductionEdits(this, id, assetBefore, project, operationId, context)];
            if (imageInputBaseline) {
                const synced = syncImageReferenceEdits(this, id, imageInputBaseline, project);
                productionUpdates.push(...synced.updates);
                for (const operation of synced.operations) {
                    const result = applyCanvasProjectOperations(project, [operation]);
                    committedOperations.push(operation); operationResults.push(...result);
                }
            }
            for (const operation of syncH3SceneImageReferences(assetBefore, project, new Set(context?.protectedPictureBindingIds || []))) {
                const result = applyCanvasProjectOperations(project, [operation]);
                committedOperations.push(operation);
                operationResults.push(...result);
            }
            if (!context?.runtimeWrite) {
                const episode = this.getDramaEpisodeByCanvasId(id);
                if (episode && editorialCheck) {
                    const owner = { kind: "episode" as const, id: episode.id };
                    const previousTargets = segmentExecutionTargets(assetBefore.nodes, owner);
                    const currentTargets = segmentExecutionTargets(project.nodes, owner);
                    const promptInputFields = ["referenceBindings", "referenceOrder", "referenceOverrides", "h3CharacterGroups", "storyboardShots", "storyboardDurations", "tailFrameContinuation", "motionContextEnabled", "videoContinuation", "taskMode"];
                    const inputFields = (clip: Record<string, unknown>) => inputHash(Object.fromEntries(promptInputFields.map(key => [key, clip[key] ?? null])));
                    for (const [targetId, previous] of previousTargets) {
                        const next = currentTargets.get(targetId);
                        const acceptedWrite = committedOperations.some(op => op.type === "update_h3_segment" && op.nodeId === next?.nodeId
                            && op.segmentId === next?.segmentId && op.promptWriteTaskId !== undefined);
                        if (acceptedWrite) continue;
                        if (!next || next.nodeId !== previous.nodeId || next.segmentId !== previous.segmentId || inputFields(next.clip) !== inputFields(previous.clip)) {
                            const state = this.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?").get(episode.id,targetId);
                            if (state?.prompt_status === "running" || state?.prompt_status === "queued" || !next) markSegmentInputChanged(this.db, episode.id, targetId);
                            else if (state) {
                                // The saved prompt remains available and can be reviewed against
                                // the newly selected references. Retire old approvals, not the body.
                                this.db.prepare("UPDATE episode_segment_prompt_states SET prompt_revision=prompt_revision+1,updated_at=? WHERE episode_id=? AND segment_id=?")
                                    .run(new Date().toISOString(),episode.id,targetId);
                            }
                        }
                    }
                }
                this.syncCommittedClipPrompts(id, assetBefore, project, committedOperations);
            }
            const revision = currentRevision + 1;
            project.revision = revision;
            project.updatedAt = new Date().toISOString();
            if (!previousRows) throw new Error(`画布不存在: ${id}`);
            writeStoredProjectDelta(this.db, previousRows, stripProjectAssets(project));
            this.invalidateProjectReadCache(id);
            syncSharedCanvasAssetRecords(this, id, project as CanvasProject, assetBefore);
            context?.persistSharedMediaVersion?.(revision);
            // Nested explicit writes retain all-or-nothing propagation. For ordinary edits only the
            // directory identity and recoverable work item share the authoritative transaction.
            const projectionEvents = context?.withinTransaction ? [] : enqueueSharedProjections(this, assetBefore, project as CanvasProject, context?.originatingProjectId);
            if (context?.withinTransaction) {
                productionUpdates.push(...propagateAssetChanges(this, id, assetBefore, project, dependentCommits, context?.originatingProjectId));
            }
            const source = context?.source || { clientId: "system:backend", kind: "system", label: "后台" };
            // expectedFields 是提交时的一次性 CAS 校验条件，被 Backend 自身规范化/共享同步补字段后
            // 常变成永久冲突基线；重放时 CAS 已不执行（committedReplay），存进历史只会拖慢整图历史重建
            // 并留下脏状态。落库前从 committedOperations 剥离，前端对账也不依赖它。
            const storedOperations = committedOperations.map((operation) => {
                if (operation && typeof operation === "object" && "expectedFields" in operation) {
                    const { expectedFields, ...rest } = operation as Record<string, unknown>;
                    return rest;
                }
                return operation;
            });
            // 批次历史先以明文落库（跳过 gzip，缩短写锁持有时长）；压缩在 COMMIT 后的派生事务里做。
            // 序列化一次后复用：大批量操作时省去第二次全量 JSON.stringify（同步 CPU）。
            const operationsJson = JSON.stringify(storedOperations);
            const resultsJson = JSON.stringify(operationResults);
            this.db.prepare("INSERT INTO canvas_operation_batches (operation_id, project_id, base_revision, revision, source_json, operations_json, results_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
                .run(operationId, id, currentRevision, revision, JSON.stringify(source), operationsJson, resultsJson, String(project.updatedAt));
            this.db.prepare("INSERT INTO canvas_command_receipts (operation_id, project_id, request_hash, committed_revision) VALUES (?, ?, ?, ?)").run(operationId, id, fingerprint, revision);
            if (context?.mcpCommand) {
                const requestHash = commandFingerprint({ tool: context.mcpCommand.tool, targetId: context.mcpCommand.targetId, request: context.mcpCommand.request });
                const command = this.db.prepare("SELECT tool, target_id, project_id FROM mcp_command_receipts WHERE operation_id = ? AND request_hash = ? AND status = 'prepared'").get(operationId, requestHash) as { tool: string; target_id: string; project_id: string | null } | undefined;
                if (!command || command.tool !== context.mcpCommand.tool || command.target_id !== context.mcpCommand.targetId || command.project_id !== id) throw collaborationError("MCP_COMMAND_MISMATCH", "MCP 冻结命令与画布提交不匹配");
                this.completeMcpCommand(operationId, revision, committedOperations);
            }
            this.db.exec(commitSql);
            // Bounded fast path keeps ordinary small edits visible immediately. The serving worker
            // independently recovers an interrupted claim or larger fan-out, without another edit.
            if (!context?.withinTransaction) {
                try {
                    if (projectionEvents.length) {
                        const projected = drainSharedProjections(this, projectionEvents);
                        productionUpdates.push(...projected.updates);
                        dependentCommits.push(...projected.commits);
                        derivedSyncError = projected.error;
                    }
                    const encodedOperations = encodeStoredJsonText(operationsJson);
                    const encodedResults = encodeStoredJsonText(resultsJson);
                    this.db.prepare("UPDATE canvas_operation_batches SET operations_json = ?, results_json = ? WHERE operation_id = ?")
                        .run(encodedOperations, encodedResults, operationId);
                } catch (error) {
                    derivedSyncError = error instanceof Error ? error.message : String(error);
                    console.error("画布主写已提交，但派生同步/历史压缩失败", error);
                }
            }
            commit = { projectId: id, operationId, baseRevision: currentRevision, revision, operations: committedOperations, operationResults, source, updatedAt: String(project.updatedAt), ...(productionUpdates.length ? { productionUpdates } : {}), ...(derivedSyncError ? { derivedSyncError } : {}), deletedAssetIds: sourceAssetsBefore.filter(asset => !this.getAssetRecord(asset.id)).map(asset => asset.id) };
        } catch (error) {
            this.db.exec(rollbackSql);
            throw error;
        }
        // 已提交的数据不能因为通知失败而被报告成事务失败，更不能尝试 ROLLBACK。
        if (context?.withinTransaction) context.deferredCommits?.push(commit, ...dependentCommits); else { this.notifyCanvasCommit(commit); for (const dependent of dependentCommits) this.notifyCanvasCommit(dependent); }
        // A delta only exposes commit identity. Full callers retain an independent,
        // freshly projected project including any write-through source changes.
        const project: CanvasProject = response === "delta" ? { id, updatedAt: commit.updatedAt } : this.getCanvasProject(id)!;
        return { project, revision: commit.revision, operationId, operationResults: commit.operationResults, operations: commit.operations, duplicated: false,
            ...(commit.productionUpdates?.length ? { productionUpdates: commit.productionUpdates } : {}),
            ...(commit.derivedSyncError ? { derivedSyncError: commit.derivedSyncError } : {}) };
    }

    notifyCanvasCommit(commit: CanvasCommit) {
        try { this.canvasCommitListener?.(commit); } catch (error) { console.error("画布提交成功，但实时通知失败", error); }
    }

    h3ExecutionDefaults(targetIds?: readonly string[]) {
        // Image-only preflight hashes must not depend on the system video model.
        if (targetIds && !targetIds.some(id => id.startsWith("segment:"))) return recordOf(this.getSetting("plugin:minimax-h3:defaults:v1"));
        return h3Defaults({ get: key => this.getSetting(key) });
    }

    canvasEditorDefaults(projectId: string): Record<string, unknown> {
        const defaults = this.h3ExecutionDefaults();
        const episode = this.getDramaEpisodeByCanvasId(projectId);
        const row = episode
            ? this.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episode.id)
            : this.db.prepare("SELECT draft_json FROM canvas_productions WHERE project_id=?").get(projectId);
        if (!row?.draft_json) return defaults;
        const data = decodeStoredJson<Record<string,any>>(row.draft_json);
        const settings = data.settings || {};
        return { ...defaults, canvasImageModels: Object.fromEntries(Object.entries(data.director?.assets || {}).flatMap(([id, value]) => {
            const asset = value as any;
            return asset.nodeId ? [[asset.nodeId, productionImageModel(settings, data.director?.source || {}, id)]] : [];
        })) };
    }

    writeBackH3Task(
        task: RuntimeTask,
        binding: { projectId: string; nodeId: string; segmentId: string; generationLogId?: string },
        output: Record<string, unknown> | null,
        completion?: { cacheFingerprint?: string; firstPassReady?: boolean },
    ): { project: CanvasProject; log: GenerationLog | null; operations: CanvasOperation[] } | null {
        // 日志描述的是任务本身的终态，不受画布 Clip 是否已被另一任务接管影响。
        // 先收口日志，再用 runtimeTaskId CAS 尝试更新画布投影；否则 CAS 失败会留下永久 running 日志。
        const currentLog = binding.generationLogId ? this.getGenerationLog(binding.generationLogId) : null;
        const actualSubmission = task.result?.actualSubmission && typeof task.result.actualSubmission === "object" ? task.result.actualSubmission as Record<string, unknown> : null;
        // 生成日志可能已按保留策略清理；任务与画布绑定仍可独立完成回写。
        const log = binding.generationLogId && currentLog
            ? this.updateGenerationLog(binding.generationLogId, {
                status: task.status === "succeeded" ? "success" : task.status === "cancelled" ? "cancelled" : "failed",
                finishedAt: new Date().toISOString(),
                durationMs: Math.max(0, Date.now() - new Date(String(currentLog?.startedAt || Date.now())).getTime()),
                outputs: output ? [output] : [],
                ...(actualSubmission ? { params: { ...(currentLog?.params || {}), actualSubmission }, promptId: String(actualSubmission.promptId || "") || undefined } : {}),
                ...(task.error ? { error: task.error } : {}),
            })
            : null;
        // 不在外部再开 BEGIN IMMEDIATE：applyCanvasProjectOperations 内部自管事务，SQLite 不支持嵌套。
        // 先做「被另一条更新的任务接管」检查（runtimeTaskId CAS），命中则放弃回写。
        const project = this.getCanvasProject(binding.projectId);
        if (!project) return null;
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
        const node = nodes.find((item) => String(item.id || "") === binding.nodeId);
        if (!node) return null;
        const metadata = recordOf(node.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
        const index = segments.findIndex((segment) => String(segment.id || "") === binding.segmentId);
        const currentTaskId = index >= 0 ? String(segments[index].runtimeTaskId || "") : "";
        if (index < 0) return null;
        const original = task.params?.parentTaskId
            ? selectionAtStart(this.getTask(String(task.params.parentTaskId)), binding.nodeId, binding.segmentId)
            : String(task.params?.historySelectionAtStart || "");
        const historyOnly = manualSelectionWins(segments[index], original);
        const exactReceipt = (Array.isArray(segments[index].results) ? segments[index].results as Array<Record<string, unknown>> : [])
            .some(t => t.taskId === task.id && t.generationLogId === binding.generationLogId && t.storageKey === output?.storageKey);
        if (historyOnly && currentTaskId !== task.id) {
            // Detached/replaced/replayed task: at most append its exact receipt. Do not
            // release the newer owner or publish its media as the node's active output.
            if (exactReceipt || !output || task.status !== "succeeded") return { project, log, operations: [] };
            const operations: CanvasOperation[] = [{ type: "update_h3_segment", nodeId: binding.nodeId, segmentId: binding.segmentId,
                expectedFields: { historySelectionId: segments[index].historySelectionId, runtimeTaskId: segments[index].runtimeTaskId },
                patch: { results: h3ResultHistory(segments[index], { ...output, taskId: task.id, generationLogId: binding.generationLogId, name: `Clip ${index + 1}` }) } }];
            this.applyCanvasProjectOperations(binding.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "H3 历史结果" } });
            return { project: this.getCanvasProject(binding.projectId)!, log, operations };
        }
        if (currentTaskId && currentTaskId !== task.id) return null;
        const inputParams = recordOf(recordOf(task.input).params);
        const frozenHash = inputParams.canvasControlHash || inputParams.canvasInputHash;
        const ordinaryHash = inputParams.ordinaryH3ControlHash;
        const defaults = this.canvasEditorDefaults(binding.projectId);
        let inputOutdated = false;
        if ((frozenHash || ordinaryHash) && !historyOnly) {
            try {
                if (ordinaryHash) {
                    // Match the planner's authoritative derived storyboard, not a
                    // possibly unmaterialized canvas slot projection. Do not write
                    // the derived view or accept an incompatible reference order.
                    let current = project;
                    const formal = productionDraftForCanvas(this, binding.projectId);
                    if (formal) {
                        const source = decodeStoredJson<Record<string, any>>(formal.snapshot);
                        const ownerNode = (current.nodes as any[]).find(node => node.id === binding.nodeId);
                        const currentClip = ownerNode?.metadata?.segments?.find((clip: any) => clip.id === binding.segmentId);
                        if (currentClip?.productionClipProjection?.targetId) {
                            const tracks = derivedStoryboardTracks(source, [currentClip]);
                            const split = splitStoryboardTracks([currentClip], tracks);
                            if (!tracks[binding.segmentId] || split.stale.length) throw new Error("Current storyboard no longer matches the accepted Clip");
                            const copy = structuredClone(ownerNode);
                            applyStoryboardTracks({ nodes: [copy] }, split.applicable);
                            current = { ...project, nodes: (project.nodes as any[]).map((node: any) => node.id === binding.nodeId ? copy : node) };
                        }
                    }
                    inputOutdated = ordinaryHash !== ordinaryH3ControlHash(current, binding.nodeId, binding.segmentId, defaults);
                } else inputOutdated = frozenHash !== inputHash(effectiveTargetInput(project, binding.nodeId, binding.segmentId, defaults));
            }
            catch { inputOutdated = true; }
        }
        const terminalStatus = historyOnly || task.status === "succeeded" ? "success" : task.status === "cancelled" ? "cancelled" : "error";
        const active = segments.find((segment) => ["queued", "loading", "awaiting_confirmation"].includes(String(segment.status || "")) && String(segment.id || "") !== binding.segmentId);
        const segmentPatch: Record<string, unknown> = {
            ...(completion?.firstPassReady !== undefined ? { firstPassReady: completion.firstPassReady } : {}),
            // A failed/unselected attempt cannot make the older selected take current.
            inputOutdated: inputOutdated || segments[index].inputOutdated === true,
            status: terminalStatus,
            progress: historyOnly ? 1 : task.progress,
            runtimeTaskId: "",
            parentTaskId: "",
            ...(historyOnly ? { errorDetails: "", failureLayer: "" } : task.error ? { errorDetails: task.error } : {}),
        };
        if (output) {
            const select = !historyOnly && task.status === "succeeded" && !inputOutdated &&
                (task.result?.specification as Record<string, unknown> | undefined)?.status !== "mismatch";
            if (select) {
                segmentPatch.inputOutdated = false;
                // The child can finish before its parent records the fingerprint.
                // Never let a newly selected take inherit proof from an older take.
                segmentPatch.cacheFingerprint = completion?.cacheFingerprint ?? "";
                segmentPatch.result = output.url;
                segmentPatch.resultStorageKey = output.storageKey;
                segmentPatch.generationLogId = binding.generationLogId || "";
            } else if (!segments[index].generationLogId) {
                // Preserve an unambiguous legacy selection before appending another same-byte attempt.
                const prior = selectedH3Take(segments[index]);
                if (prior?.generationLogId) segmentPatch.generationLogId = prior.generationLogId;
            }
            segmentPatch.results = h3ResultHistory(segments[index], { ...output, name: `Clip ${index + 1}`,
                taskId: task.id, ...(binding.generationLogId ? { generationLogId: binding.generationLogId } : {}), inputHash: frozenHash });
        }
        const operations: CanvasOperation[] = [{
            type: "update_h3_segment",
            nodeId: binding.nodeId,
            segmentId: binding.segmentId,
            patch: segmentPatch,
            // CAS：只有当 segment 的 runtimeTaskId 仍指向本任务时才回写，防止新任务接管本段后被旧结果覆盖。
            expectedFields: { runtimeTaskId: task.id },
        }];
        // 节点级元数据（status / runProgress / content / storageKey）走 update_node，不动 segments 字段。
        // 注意：不再写 metadata.materials（迁移 v4 起停摆）。materials 历史由 generation_logs.outputs_json 承担，
        // 前端通过 MCP tool h3_get_node_materials / REST /canvas/nodes/:id/materials 按需取，metadata 体积随之下降。
        const nodeMetadataPatch: Record<string, unknown> = {
            status: active ? String(active.status || "loading") : terminalStatus,
            runProgress: Math.max(Number(active?.progress || 0), task.progress),
            runtimeTaskId: String(active?.parentTaskId || (active?.status === "awaiting_confirmation" ? active?.runtimeTaskId : "") || ""),
        };
        if (output && segmentPatch.resultStorageKey) {
            nodeMetadataPatch.content = output.url;
            nodeMetadataPatch.storageKey = output.storageKey;
        }
        operations.push({ type: "update_node", id: binding.nodeId, metadata: nodeMetadataPatch });
        try {
            this.applyCanvasProjectOperations(binding.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "H3 任务" } });
        } catch (error) {
            // 409（revision 过期）或 update_h3_segment CAS 失败（runtimeTaskId 已被清空 / 改了）都视为放弃回写。
            const message = error instanceof Error ? error.message : String(error);
            if (/CAS 失败|expectedRevision|revision/i.test(message)) return null;
            throw error;
        }
        // 尾帧抽取入队（影策 drama_tail_worker.go）：源段开了 tailFrameContinuation 且这次真写了成片时，
        // 按成片 storageKey 幂等入队；不在这里 spawn ffmpeg（回写热路径），worker 异步抽取并写锚点。
        if (output && !inputOutdated && segmentPatch.resultStorageKey && segments[index]?.tailFrameContinuation === true) {
            this.enqueueTailFrame({
                resourceKey: String(segmentPatch.resultStorageKey), projectId: binding.projectId,
                nodeId: binding.nodeId, segmentId: binding.segmentId,
                generationLogId: binding.generationLogId ? String(binding.generationLogId) : "",
            });
        }
        // 成片换件后核对集级成片清单：compose 快照的 manifest 仍指向本段旧 key 时点亮 final_stale，
        // 避免重跑后的成片继续以「未过期」身份进入审片与交付。核对失败不阻断回写。
        if (output && segmentPatch.resultStorageKey) {
            try {
                this.markFinalStaleOnResultMove(binding.projectId, binding.segmentId, String(segmentPatch.resultStorageKey));
            } catch { /* 核对属旁路，失败只影响 stale 标记 */ }
        }
        return { project: this.getCanvasProject(binding.projectId)!, log, operations };
    }

    /** 尾帧抽取幂等入队（同一成片 storageKey 只抽一次；失败/死信超上限时跳过入队，不阻断主链）。 */
    enqueueTailFrame(input: { resourceKey: string; projectId: string; nodeId: string; segmentId: string; generationLogId?: string }): boolean {
        if (!input.resourceKey) return false;
        const limit = 256; // 影策失败缓存上限
        const pending = Number((this.db.prepare(
            "SELECT COUNT(*) AS n FROM h3_tail_frame_jobs WHERE status IN ('failed','dead')"
        ).get() as { n?: number } | undefined)?.n || 0);
        if (pending >= limit) return false;
        const now = new Date().toISOString();
        return this.db.prepare(`INSERT OR IGNORE INTO h3_tail_frame_jobs
            (resource_key, project_id, node_id, segment_id, generation_log_id, source_storage_key, status, attempts, next_at, started_at, created_at, updated_at)
            VALUES (?,?,?,?,?,?,'queued',0,?,?,?,?)`)
            .run(input.resourceKey, input.projectId, input.nodeId, input.segmentId, input.generationLogId || "", input.resourceKey, now, now, now, now).changes === 1;
    }

    writeBackCanvasImageTask(
        task: RuntimeTask,
        input: { projectId: string; nodeId: string; prompt: string; model: string; references?: Array<Record<string, unknown>>; resultPolicy?: "replace-active" | "append"; imageIds?: string[] },
        media: Array<Record<string, unknown>>,
    ): { project: CanvasProject; operations: CanvasOperation[] } | null {
            const project = this.getCanvasProject(input.projectId);
            if (!project) return null;
            const nodes = Array.isArray(project.nodes) ? structuredClone(project.nodes) as Array<Record<string, any>> : [];
            const connections = Array.isArray(project.connections) ? structuredClone(project.connections) as Array<Record<string, any>> : [];
            const source = nodes.find((item) => String(item.id || "") === input.nodeId);
            if (!source) return null;
            // runtimeTaskId 守卫：目标节点必须仍由本任务持有。目标缺失时按源节点回退，
            // 否则预建独立结果节点未落库的旧提交会静默丢图且源节点永久 loading。
            const runtimeTaskId = String(recordOf(source.metadata).runtimeTaskId || "");
            const sourceNodeId = String(recordOf(task.input).sourceNodeId || "");
            const sourceCarrier = sourceNodeId && sourceNodeId !== input.nodeId
                ? nodes.find((item) => String(item.id || "") === sourceNodeId)
                : undefined;
            const sourceCarriesTask = Boolean(sourceCarrier && String(recordOf(sourceCarrier.metadata).runtimeTaskId || "") === task.id);
            if (runtimeTaskId !== task.id && !sourceCarriesTask) return null;
            const sourceMetadata = recordOf(source.metadata);
            const frozenHash = recordOf(recordOf(task.input).params).canvasControlHash || recordOf(recordOf(task.input).params).canvasInputHash;
            let changed = false;
            if (frozenHash) {
                try { changed = frozenHash !== inputHash(effectiveTargetInput(project, input.nodeId, undefined, this.canvasEditorDefaults(input.projectId))); } catch { changed = true; }
            }
            const target = entityImageTarget(source);
            const partial = target && task.status === "failed";
            if (changed || partial || (task.params?.entityImageTarget && task.params.entityImageTarget !== target)) {
                const history = Array.isArray(sourceMetadata.generatedImageHistory) ? sourceMetadata.generatedImageHistory as unknown[] : [];
                const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId, metadata: {
                    generatedImageHistory: [...history, ...media.map(output => ({ ...output, taskId: task.id, inputHash: frozenHash }))],
                    ...(partial ? { status: "error", errorDetails: task.error } : { inputOutdated: true, status: "success", runProgress: 1 }),
                }, ...(runtimeTaskId === task.id ? { metadataDelete: ["runtimeTaskId"] } : {}) }];
                const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "保留生成历史" } });
                return { project: result.project, operations: result.operations };
            }
            if (recordOf(recordOf(task.input).params).writeBackToTarget === true) {
                const output = target ? media.findLast(item => item.storageKey) : media[0];
                if (!output) throw new Error(target ? "实体生成结果缺少归档媒体" : "生成完成但没有返回图片");
                const taskParams = recordOf(recordOf(task.input).params);
                const productionInput = recordOf(sourceMetadata.productionImageInput);
                const projection = recordOf(sourceMetadata.productionImageProjection);
                const projectedPrompt = String(recordOf(projection.nextValues).prompt || "");
                const restoreFrozenProductionPrompt = taskParams.canvasFrozenInput === true
                    && !String(sourceMetadata.prompt || "").trim()
                    && Boolean(input.prompt)
                    && projectedPrompt === input.prompt
                    && productionInput.promptHash === crypto.createHash("sha256").update(input.prompt).digest("hex")
                    && productionInput.stale !== true
                    && !(Array.isArray(projection.conflicts) && projection.conflicts.includes("prompt"));
                // Commit the authoritative slot once. A preceding legacy preview write would also
                // replace the cover and briefly invalidate unrelated consumers' explicit selections.
                const shared = target && recordOf(sourceMetadata.sharedAssetReference).writeThrough === true
                    ? sharedEntityOutput(task, output, this.getMediaFile(String(output.storageKey))) : undefined;
                const entity = target ? entityNodeImageUpdates(project, input.nodeId, [shared || output])[0] : undefined;
                const metadata = {
                    ...(entity ? recordOf(entity.metadata) : {
                        content: output.url, url: output.url, storageKey: output.storageKey || "", mimeType: output.mimeType || "image/png",
                        bytes: output.bytes, naturalWidth: output.width, naturalHeight: output.height,
                    }),
                    // 提示词与 composerContent 成对写入：画布输入框和用户回看都以 composerContent 为准，
                    // 只写 prompt 会让生成节点打开后显示为空（共享资产画布的生图节点曾踩此坑）。
                    ...(!taskParams.canvasFrozenInput || restoreFrozenProductionPrompt
                        ? { prompt: input.prompt, composerContent: input.prompt, model: input.model }
                        : {}),
                    generationType: input.references?.length ? "edit" : "generation",
                    status: "success", runProgress: 1, generationTaskId: task.id, inputOutdated: false, generatedImageHistory: [...(Array.isArray(sourceMetadata.generatedImageHistory) ? sourceMetadata.generatedImageHistory : []), ...media.map(output => ({ ...output, taskId: task.id, inputHash: frozenHash }))],
                };
                const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId, metadata,
                    metadataDelete: ["runtimeTaskId", "errorDetails", ...(entity?.metadataDelete as string[] || [])] },
                    ...linkedCharacterImageUpdates(project, input.nodeId, media)];
                const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations,
                    { runtimeWrite: true, operationId: `image-task-result:${task.id}`, source: { clientId: `task:${task.id}`, kind: "task", label: "图片生成任务" },
                        imageCompletion: shared ? { taskId: task.id, nodeId: input.nodeId, storageKey: shared.storageKey } : undefined });
                return { project: result.project, operations: result.operations };
            }
            if (input.imageIds) {
                if (!media.length) throw new Error("生成完成但没有返回图片");
                const slots = completedImageSlots(sourceMetadata, input.imageIds, media, task.id, this.getTaskSequence(task.id));
                const initialSize = recordOf(task.params.imageTargetSize);
                const keepSmartLayout = source.type === "config" && sourceMetadata.smart === true;
                const resultSize = slots.content && !keepSmartLayout && !sourceMetadata.freeResize && !sourceMetadata.userSized && source.width === initialSize.width && source.height === initialSize.height
                    ? fitImageNodeSize(Number(slots.naturalWidth || 0), Number(slots.naturalHeight || 0)) : {};
                const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId,
                    patch: resultSize,
                    metadata: { ...slots, status: "success", runProgress: 1, generationTaskId: task.id },
                    metadataDelete: ["runtimeTaskId", "errorDetails"] },
                    ...linkedCharacterImageUpdates(project, input.nodeId, media),
                    ...imageSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, "success"),
                    ...(sourceCarriesTask ? [{ type: "update_node" as const, id: sourceNodeId, metadata: { status: "success" }, metadataDelete: ["runtimeTaskId", "errorDetails"] }] : [])];
                const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations,
                    { runtimeWrite: true, operationId: `image-task-result:${task.id}`, source: { clientId: `task:${task.id}`, kind: "task", label: "图片生成任务" } });
                return { project: result.project, operations: result.operations };
            }
            const operations: CanvasOperation[] = [];
            const activeIds = new Set(Array.isArray(sourceMetadata.generatedResultIds)
                ? sourceMetadata.generatedResultIds.map(String)
                : [String(sourceMetadata.primaryImageId || "")].filter(Boolean));
            if ((input.resultPolicy || "replace-active") === "replace-active" && activeIds.size) {
                for (let index = nodes.length - 1; index >= 0; index--) if (activeIds.has(String(nodes[index].id || ""))) {
                    operations.push({ type: "delete_node", id: String(nodes[index].id) });
                    nodes.splice(index, 1);
                }
                for (let index = connections.length - 1; index >= 0; index--) {
                    if (activeIds.has(String(connections[index].fromNodeId || "")) || activeIds.has(String(connections[index].toNodeId || ""))) {
                        operations.push({ type: "delete_connections", id: String(connections[index].id) });
                        connections.splice(index, 1);
                    }
                }
            }
            const sourcePosition = recordOf(source.position);
            const sourceWidth = Number(source.width || 320);
            const createdIds: string[] = [];
            // 结果节点尺寸收口到图片节点默认尺寸（340×240 包围盒）并保持原始宽高比，
            // 与前端画布生成同一口径；不再直接用图片原始像素（gpt-image 输出 1024/1536 会让节点异常巨大）。
            const outputSizes = media.map((output) => fitImageNodeSize(Number(output.width || 0), Number(output.height || 0)));
            let resultX = Number(sourcePosition.x || 0) + sourceWidth + 96;
            media.forEach((output, index) => {
                const id = `image-${crypto.randomUUID()}`;
                createdIds.push(id);
                const { width, height } = outputSizes[index];
                const resultNode = {
                    id,
                    type: "image",
                    title: `${String(source.title || "图片生成")}｜结果${media.length > 1 ? ` ${index + 1}` : ""}`,
                    position: { x: resultX, y: Number(sourcePosition.y || 0) },
                    width,
                    height,
                    metadata: {
                        content: output.url,
                        url: output.url,
                        storageKey: output.storageKey || "",
                        mimeType: output.mimeType || "image/png",
                        bytes: output.bytes,
                        naturalWidth: output.width,
                        naturalHeight: output.height,
                        prompt: input.prompt,
                        model: input.model,
                        generationType: input.references?.length ? "edit" : "generation",
                        source: "Backend canvas image dispatcher",
                        status: "success",
                    },
                };
                const connection = { id: `connection-${crypto.randomUUID()}`, fromNodeId: input.nodeId, toNodeId: id };
                nodes.push(resultNode);
                connections.push(connection);
                operations.push({ ...resultNode, nodeType: "image", type: "add_node" });
                operations.push({ type: "connect_nodes", ...connection });
                // 多张结果按实际节点宽度依次排开（原先按固定 720 步长，是 680 宽节点的假设）
                resultX += width + 40;
            });
            if (!createdIds.length) throw new Error("生成完成但没有返回图片");
            const sourceMetadataPatch = { status: "success", primaryImageId: createdIds[0], generatedResultIds: createdIds, generationTaskId: task.id };
            source.metadata = { ...sourceMetadata, ...sourceMetadataPatch };
            operations.push({ type: "update_node", id: input.nodeId, metadata: sourceMetadataPatch, metadataDelete: ["runtimeTaskId", "errorDetails"] });
            operations.push(...imageSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, "success"));
            const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "图片生成任务" } });
            return { project: result.project, operations: result.operations };
    }

    markCanvasImageTaskFailed(task: RuntimeTask, input: { projectId: string; nodeId: string }, error: string): { project: CanvasProject; operations: CanvasOperation[] } | null {
            const project = this.getCanvasProject(input.projectId);
            if (!project) return null;
            const nodes = Array.isArray(project.nodes) ? structuredClone(project.nodes) as Array<Record<string, any>> : [];
            const source = nodes.find((item) => String(item.id || "") === input.nodeId);

            // 与 writeBackCanvasImageTask 同口径：目标未持有时按源节点回退，避免源节点残留 loading。
            const runtimeTaskId = String(recordOf(source?.metadata).runtimeTaskId || "");
            const sourceNodeId = String(recordOf(task.input).sourceNodeId || "");
            const sourceCarrier = sourceNodeId && sourceNodeId !== input.nodeId
                ? nodes.find((item) => String(item.id || "") === sourceNodeId)
                : undefined;
            const sourceCarriesTask = Boolean(sourceCarrier && String(recordOf(sourceCarrier.metadata).runtimeTaskId || "") === task.id);
            if (runtimeTaskId !== task.id && !sourceCarriesTask) return null;
            const status = task.status === "cancelled" ? "cancelled" : "error";
            const errorDetails = task.status === "cancelled" ? undefined : error;
            if (!source || (runtimeTaskId && runtimeTaskId !== task.id)) {
                const operations = imageSourceStatus(project, input.nodeId, sourceNodeId, task.id, status);
                if (!operations.length) return null;
                const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations, {runtimeWrite: true, source: {clientId: `task:${task.id}`, kind: "task", label: "图片旧任务解绑"}});
                return {project: result.project, operations: result.operations};
            }
            const failedIds = Array.isArray(task.input.imageIds) ? task.input.imageIds.map(String).filter(Boolean) : [];
            const dropPatch = dropImageSlots(project, input.nodeId, failedIds);
            const metadataPatch = { status, runtimeTaskId: undefined, errorDetails, ...dropPatch };
            source.metadata = { ...recordOf(source.metadata), ...metadataPatch };
            const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId, metadata: metadataPatch, metadataDelete: task.status === "cancelled" ? ["runtimeTaskId", "errorDetails"] : ["runtimeTaskId"] }];
            operations.push(...imageSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, status));
            if (sourceCarriesTask) operations.push({ type: "update_node", id: sourceNodeId, metadata: { status, ...(status === "error" ? { errorDetails: error } : {}) }, metadataDelete: status === "cancelled" ? ["runtimeTaskId", "errorDetails"] : ["runtimeTaskId"] });
            const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "图片生成任务" } });
            return { project: result.project, operations: result.operations };
    }

    writeBackCanvasVideoTask(task: RuntimeTask, input: { projectId: string; nodeId: string; prompt: string; model: string }, media: Record<string, unknown>): { project: CanvasProject; operations: CanvasOperation[] } | null {
            const project = this.getCanvasProject(input.projectId);
            if (!project) return null;
            const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
            const node = nodes.find((item) => String(item.id || "") === input.nodeId);
            if (!node) return null;
            const metadata = recordOf(node.metadata);
            const ownCancelledSlot = !metadata.runtimeTaskId && metadata.status === "cancelled"
                && metadata.recoverableVideoTaskId === task.id && task.result?.recoveredCancelledVideo === true;
            if (metadata.runtimeTaskId !== task.id && !ownCancelledSlot) return null;
            const initialSize = recordOf(task.params.videoTargetSize);
            const naturalWidth = Number(media.width || 0);
            const naturalHeight = Number(media.height || 0);
            const keepSmartLayout = node.type === "config" && metadata.smart === true;
            const size = !keepSmartLayout && !metadata.freeResize && !metadata.userSized && node.width === initialSize.width && node.height === initialSize.height && naturalWidth > 0 && naturalHeight > 0
                ? fitImageNodeSize(naturalWidth, naturalHeight) : {};
            const patch = {
                status: "success", runProgress: 1, generationTaskId: task.id,
                content: media.url, storageKey: media.storageKey || "", mimeType: media.mimeType || "video/mp4",
                bytes: media.bytes, naturalWidth: media.width, naturalHeight: media.height, durationMs: media.durationMs,
                prompt: input.prompt, model: input.model,
            };
            const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId, patch: size, metadata: patch, metadataDelete: ["runtimeTaskId", "recoverableVideoTaskId", "errorDetails"] }];
            operations.push(...canvasMediaSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, "success"));
            const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations,
                { runtimeWrite: true, operationId: `video-task-result:${task.id}`, source: { clientId: `task:${task.id}`, kind: "task", label: "视频生成任务" } });
            return { project: result.project, operations: result.operations };
    }

    markCanvasVideoTaskFailed(task: RuntimeTask, input: { projectId: string; nodeId: string }, error: string): { project: CanvasProject; operations: CanvasOperation[] } | null {
            const project = this.getCanvasProject(input.projectId);
            if (!project) return null;
            const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === input.nodeId) as Record<string, any> | undefined;
            if (!node || String(recordOf(node.metadata).runtimeTaskId || "") !== task.id) return null;
            const status = task.status === "cancelled" ? "cancelled" : "error";
            const held = task.result?.engineSubmissionPending === true;
            const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId, metadata: {
                    status, errorDetails: status === "error" ? error : undefined,
                    ...(status === "cancelled" && held ? { recoverableVideoTaskId: task.id } : {}),
                },
                metadataDelete: status === "cancelled" ? ["runtimeTaskId", "errorDetails", ...(held ? [] : ["recoverableVideoTaskId"])]
                    : held ? [] : ["runtimeTaskId", "recoverableVideoTaskId"] }];
            operations.push(...canvasMediaSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, status));
            const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations,
                { runtimeWrite: true, operationId: `video-task-${status === "cancelled" ? "cancelled" : held ? "held" : "failed"}:${task.id}`, source: { clientId: `task:${task.id}`, kind: "task", label: "视频生成任务" } });
            return { project: result.project, operations: result.operations };
    }

    writeBackCanvasAudioTask(task: RuntimeTask, input: { projectId: string; nodeId: string; prompt: string; model: string }, media: Record<string, unknown>): { project: CanvasProject; operations: CanvasOperation[] } | null {
        const project = this.getCanvasProject(input.projectId);
        if (!project) return null;
        const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === input.nodeId) as Record<string, any> | undefined;
        if (!node || String(recordOf(node.metadata).runtimeTaskId || "") !== task.id || this.getTask(task.id)?.status === "cancelled") return null;
        const metadata = { status: "success", runProgress: 1, generationTaskId: task.id, content: media.url, storageKey: media.storageKey || "", mimeType: media.mimeType || "audio/mpeg", bytes: media.bytes, durationMs: media.durationMs, prompt: input.prompt, model: input.model };
        const operations: CanvasOperation[] = [{ type: "update_node", id: input.nodeId, metadata, metadataDelete: ["runtimeTaskId", "errorDetails"] }];
        operations.push(...canvasMediaSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, "success"));
        const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, operationId: `audio-task-result:${task.id}`, source: { clientId: `task:${task.id}`, kind: "task", label: "音频生成任务" } });
        return { project: result.project, operations: result.operations };
    }

    markCanvasAudioTaskFailed(task: RuntimeTask, input: { projectId: string; nodeId: string }, error: string): { project: CanvasProject; operations: CanvasOperation[] } | null {
        const project = this.getCanvasProject(input.projectId);
        if (!project) return null;
        const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === input.nodeId) as Record<string, any> | undefined;
        const status = task.status === "cancelled" ? "cancelled" : "error";
        const operations: CanvasOperation[] = node && recordOf(node.metadata).runtimeTaskId === task.id ? [{ type: "update_node", id: input.nodeId, metadata: { status, errorDetails: status === "error" ? error : undefined }, metadataDelete: status === "cancelled" ? ["runtimeTaskId", "errorDetails"] : ["runtimeTaskId"] }] : [];
        operations.push(...canvasMediaSourceStatus(project, input.nodeId, task.input.sourceNodeId as string | undefined, task.id, status));
        if (!operations.length) return null;
        const result = this.applyCanvasProjectOperations(input.projectId, Number(project.revision || 0), operations, { runtimeWrite: true, operationId: `audio-task-failed:${task.id}`, source: { clientId: `task:${task.id}`, kind: "task", label: "音频生成任务" } });
        return { project: result.project, operations: result.operations };
    }

    /**
     * 画布 → 剧目：分集画布（drama_episodes.canvas_id）或剧目的共享资产画布。
     * 画风这类剧目级设置只认这一条链，别去猜 canvas_projects 上的字段（它没有 folder_id）。
     */
    getDramaIdByCanvasId(canvasId: string): string {
        const id = String(canvasId || "");
        if (!id) return "";
        const episode = this.getDramaEpisodeByCanvasId(id);
        if (episode?.dramaId) return String(episode.dramaId);
        const shared = this.db.prepare("SELECT folder_id FROM drama_projects WHERE shared_asset_canvas_id=?").get(id) as { folder_id?: string } | undefined;
        return shared?.folder_id ? String(shared.folder_id) : "";
    }

    deleteCanvasProject(id: string): number {
        if (this.getDramaEpisodeByCanvasId(id) || this.db.prepare("SELECT 1 FROM drama_projects WHERE shared_asset_canvas_id=?").get(id)) {
            throw new Error("画布仍绑定制作对象，不能从画布库删除");
        }
        return Number(this.db.prepare("DELETE FROM canvas_projects WHERE id = ?").run(id).changes);
    }

    listCanvasFolders(id?: string): CanvasFolder[] {
        const rows = this.db.prepare(
            "SELECT f.*, d.outline, d.description, d.cover_storage_key, d.tags_json, d.shared_asset_canvas_id, d.production_plan_json, d.updated_at AS drama_updated_at, CASE WHEN d.folder_id IS NULL THEN 0 ELSE 1 END AS is_drama FROM canvas_folders f LEFT JOIN drama_projects d ON d.folder_id = f.id" + (id ? " WHERE f.id = ?" : "") + " ORDER BY f.created_at ASC"
        ).all(...(id ? [id] : [])) as Array<Record<string, unknown>>;
        return rows.map((row) => {
            const value = JSON.parse(String(row.tags_json || "[]"));
            const tags = Array.isArray(value) ? value.map(String) : [];
            return {
                id: String(row.id), name: String(row.name), createdAt: String(row.created_at),
                updatedAt: String(row.drama_updated_at || row.created_at),
                outline: String(row.outline || ""), description: String(row.description || ""),
                coverStorageKey: row.cover_storage_key ? String(row.cover_storage_key) : null, tags,
                isDrama: Number(row.is_drama) === 1,
                sharedAssetCanvasId: row.shared_asset_canvas_id ? String(row.shared_asset_canvas_id) : null,
                ...(row.production_plan_json ? { productionPlan: dramaProductionPlanSchema.parse(JSON.parse(String(row.production_plan_json))) } : {}),
            };
        });
    }

    upsertCanvasFolder(folder: CanvasFolder) {
        const plan = folder.productionPlan === undefined ? undefined : dramaProductionPlanSchema.parse(folder.productionPlan);
        if (folder.sharedAssetCanvasId !== undefined) {
            const current = this.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get(folder.id);
            if ((current?.shared_asset_canvas_id || null) !== folder.sharedAssetCanvasId) throw new Error("共享资产画布绑定由正式准备接口维护，不能改绑");
        }
        const updatedAt = String(folder.updatedAt || new Date().toISOString());
        const tags = Array.isArray(folder.tags) ? folder.tags.map(String) : [];
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (plan !== undefined && folder.expectedPlanningUpdatedAt !== undefined) {
                const prior = this.db.prepare("SELECT updated_at FROM drama_projects WHERE folder_id=?").get(folder.id);
                if (String(prior?.updated_at || "") !== folder.expectedPlanningUpdatedAt) throw new Error("剧目规划已被其他窗口修改，请保留草稿并重新读取后再保存");
            }
            if (plan !== undefined && folder.expectedPlanningUpdatedAt === undefined) {
                const prior = this.db.prepare("SELECT production_plan_json FROM drama_projects WHERE folder_id=?").get(folder.id);
                if (prior && String(prior.production_plan_json || "") !== JSON.stringify(plan)) throw new Error("修改剧目规划需要读取当前版本并显式确认");
            }
            this.db.prepare(
                "INSERT INTO canvas_folders (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name"
            ).run(folder.id, folder.name, folder.createdAt);
            // 旧客户端没有 isDrama 字段，按原行为创建剧目；新画布普通文件夹显式传 false。
            if (folder.isDrama !== false) {
                this.db.prepare(
                    "INSERT INTO drama_projects (folder_id, outline, description, cover_storage_key, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(folder_id) DO UPDATE SET outline = excluded.outline, description = excluded.description, cover_storage_key = excluded.cover_storage_key, tags_json = excluded.tags_json, updated_at = excluded.updated_at"
                ).run(folder.id, String(folder.outline || ""), String(folder.description || ""), folder.coverStorageKey || null, JSON.stringify(tags), updatedAt);
            }
            if (plan !== undefined && folder.isDrama !== false) this.db.prepare("UPDATE drama_projects SET production_plan_json=? WHERE folder_id=?").run(JSON.stringify(plan), folder.id);
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
        const { expectedPlanningUpdatedAt: _expected, ...savedFolder } = folder;
        return { ...savedFolder, updatedAt, outline: String(folder.outline || ""), description: String(folder.description || ""), coverStorageKey: folder.coverStorageKey || null, tags, isDrama: this.isDramaProject(folder.id) };
    }

    // ── 强一致分集：稳定章节 ID + plan_cursor 游标 + 单事务批量建集 ─────────────

    /** 读剧目级规划游标；不存在返回 null。 */
    getEpisodePlanningState(dramaId: string): EpisodePlanningState | null {
        const row = this.db.prepare("SELECT * FROM drama_episode_planning_state WHERE drama_id=?").get(dramaId) as Record<string, unknown> | undefined;
        return row ? this.mapPlanningStateRow(row) : null;
    }

    private mapPlanningStateRow(row: Record<string, unknown>): EpisodePlanningState {
        return {
            dramaId: String(row.drama_id),
            episodeMode: String(row.episode_mode || "chapter"),
            planCursor: Number(row.plan_cursor || 0),
            planDone: Number(row.plan_done || 0) === 1,
            sourceFingerprint: String(row.source_fingerprint || ""),
            lastChapterIndex: Number(row.last_chapter_index || 0),
            batchChapters: Number(row.batch_chapters || 12),
            batchChars: Number(row.batch_chars || 30000),
            updatedAt: String(row.updated_at || ""),
        };
    }

    private mapSourceChapterRow(row: Record<string, unknown>): SourceChapter {
        return {
            id: String(row.id), dramaId: String(row.drama_id), chapterIndex: Number(row.chapter_index),
            title: String(row.title || ""), body: String(row.body || ""), bodyHash: String(row.body_hash || ""), chars: Number(row.chars || 0),
            sourceFormat: String(row.source_format || ""), revision: Number(row.revision || 0), updatedAt: String(row.updated_at || ""),
        };
    }

    /**
     * 首次切章写入 source_chapters 并给出持久 ID；指纹未变时直接复用，不再重跑切章。
     * 稳定 ID 按 (drama_id, chapter_index) 落库，正文变了也保留同一 ID（只更新 hash/title）。
     */
    syncSourceChapters(dramaId: string, sourceScript: string, split: { excluded: readonly number[]; maxChars: number }, episodeMode = "chapter", sourceFormat?: "novel" | "script" | "storyboard"): { chapters: SourceChapter[]; fingerprint: string; reused: boolean } {
        const excluded = new Set((split.excluded || []).map(Number));
        const maxChars = Number(split.maxChars) || 3000;
        const fingerprint = crypto.createHash("sha256")
            .update("source-chapters-v1").update("\0").update(String(sourceScript || "")).update("\0")
            .update(JSON.stringify({ maxChars, excluded: [...excluded].sort((left, right) => left - right), sourceFormat })).digest("hex");
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const state = this.getEpisodePlanningState(dramaId);
            if (state && state.sourceFingerprint === fingerprint && state.lastChapterIndex > 0) {
                const rows = this.db.prepare("SELECT * FROM source_chapters WHERE drama_id=? ORDER BY chapter_index ASC").all(dramaId) as Array<Record<string, unknown>>;
                if (rows.length) {
                    this.db.exec("COMMIT");
                    return { chapters: rows.map((row) => this.mapSourceChapterRow(row)), fingerprint, reused: true };
                }
            }
            // 后端复用 canvas-agent 的同一套切章规则（drama-planning-routes 的口径），保证章序号一致。
            const splitResult = analyzeNovelChapters(String(sourceScript || ""), { maxChars, minChars: 200 });
            const eligible = splitResult.chapters.filter((chapter) => !excluded.has(chapter.index));
            const lastChapterIndex = eligible.reduce((max, chapter) => Math.max(max, chapter.index), 0);
            for (const chapter of eligible) {
                const bodyHash = crypto.createHash("sha256").update(chapter.body).digest("hex");
                const prior = this.db.prepare("SELECT id FROM source_chapters WHERE drama_id=? AND chapter_index=?").get(dramaId, chapter.index) as { id: string } | undefined;
                if (prior) {
                    this.db.prepare("UPDATE source_chapters SET title=?, body=?, body_hash=?, chars=?, source_format=COALESCE(?, source_format), revision=revision+1, updated_at=? WHERE id=?").run(chapter.title, chapter.body, bodyHash, chapter.body.length, sourceFormat ?? null, now, prior.id);
                } else {
                    this.db.prepare("INSERT INTO source_chapters (id, drama_id, chapter_index, title, body, body_hash, chars, source_format, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
                        .run(crypto.randomUUID(), dramaId, chapter.index, chapter.title, chapter.body, bodyHash, chapter.body.length, sourceFormat ?? "", now, now);
                }
            }
            if (state) {
                this.db.prepare("UPDATE drama_episode_planning_state SET source_fingerprint=?, last_chapter_index=?, updated_at=? WHERE drama_id=?").run(fingerprint, lastChapterIndex, now, dramaId);
            } else {
                this.db.prepare("INSERT INTO drama_episode_planning_state (drama_id, episode_mode, plan_cursor, plan_done, source_fingerprint, last_chapter_index, batch_chapters, batch_chars, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
                    .run(dramaId, episodeMode, 0, 0, fingerprint, lastChapterIndex, 12, 30000, now);
            }
            this.db.exec("COMMIT");
        } catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw error; }
        const rows = this.db.prepare("SELECT * FROM source_chapters WHERE drama_id=? ORDER BY chapter_index ASC").all(dramaId) as Array<Record<string, unknown>>;
        return { chapters: rows.map((row) => this.mapSourceChapterRow(row)), fingerprint, reused: false };
    }

    /** 只读取已持久化的章节 IR（完成后复用，绝不重算）。 */
    listSourceChapters(dramaId: string): SourceChapter[] {
        const rows = this.db.prepare("SELECT * FROM source_chapters WHERE drama_id=? ORDER BY chapter_index ASC").all(dramaId) as Array<Record<string, unknown>>;
        return rows.map((row) => this.mapSourceChapterRow(row));
    }

    /** 按稳定章 ID 读单章原文（含正文）；传 dramaId 时顺带做剧目归属校验。 */
    getSourceChapter(chapterId: string, dramaId?: string): SourceChapter | null {
        const row = dramaId
            ? this.db.prepare("SELECT * FROM source_chapters WHERE id=? AND drama_id=?").get(chapterId, dramaId)
            : this.db.prepare("SELECT * FROM source_chapters WHERE id=?").get(chapterId);
        return row ? this.mapSourceChapterRow(row as Record<string, unknown>) : null;
    }

    /** 按集反查它覆盖的章节（含正文）：chapter_ids_json 的稳定 ID → source_chapters 行，按章序号升序。 */
    listEpisodeChapters(episodeId: string): SourceChapter[] {
        const episode = this.getDramaEpisode(episodeId);
        if (!episode?.chapterIds?.length) return [];
        const ids = [...new Set(episode.chapterIds)];
        const placeholders = ids.map(() => "?").join(",");
        const rows = this.db.prepare(`SELECT * FROM source_chapters WHERE id IN (${placeholders})`).all(...ids) as Array<Record<string, unknown>>;
        const byId = new Map(rows.map((row) => [String(row.id), this.mapSourceChapterRow(row)] as const));
        return ids.map((id) => byId.get(id)).filter((chapter): chapter is SourceChapter => Boolean(chapter))
            .sort((left, right) => left.chapterIndex - right.chapterIndex);
    }

    /**
     * 集级原文章节（影策 loadChapters(e.ChapterIDsJSON) 的唯一口径）：优先用绑定章节；
     * 手工加集导入的原文没有走分集规划、未绑定章节时，用本集 sourceText 合成同样的一章。
     * 原文对照、按章编辑、script-proposal 与 pipeline 都走这里，避免各入口回退到不同原文。
     */
    listEpisodeSourceChapters(episodeId: string): SourceChapter[] {
        const bound = this.listEpisodeChapters(episodeId);
        if (bound.length) return bound;
        const episode = this.getDramaEpisode(episodeId);
        const body = String(episode?.sourceText || "");
        if (!episode || !body.trim()) return [];
        return [{
            id: `episode-source:${episode.id}`,
            dramaId: episode.dramaId,
            chapterIndex: episode.episodeNumber,
            title: `第 ${episode.episodeNumber} 集原文`,
            body,
            bodyHash: crypto.createHash("sha256").update(body).digest("hex"),
            chars: body.length,
            sourceFormat: SOURCE_CHAPTER_FORMATS.has(String(episode.sourceFormat || "")) ? String(episode.sourceFormat) : "novel",
            revision: 0,
            updatedAt: episode.updatedAt,
        }];
    }

    /**
     * 单章原文写入（影策 UpdateDramaChapter 同款语义）：只改正文/标题/素材类型，
     * 不改章节数、稳定 ID 与分集结果；plan_done 后依然允许改，改完由前端提示「重新改编」。
     * 写 source_chapters.body 并重算 body_hash/chars；revision/updatedAt 乐观锁 + 同值幂等重放。
     * 入口护栏：单章正文不超过 12000 字（对齐影策 ScriptSourceChapterRunes），超限拒绝、不截断。
     */
    updateSourceChapter(input: {
        chapterId: string;
        dramaId?: string;
        body?: string;
        title?: string;
        sourceFormat?: string;
        expectedRevision?: number;
        expectedUpdatedAt?: string;
    }): { chapter: SourceChapter; changed: boolean; affectedEpisodeIds: string[] } {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const row = (input.dramaId
                ? this.db.prepare("SELECT * FROM source_chapters WHERE id=? AND drama_id=?").get(input.chapterId, input.dramaId)
                : this.db.prepare("SELECT * FROM source_chapters WHERE id=?").get(input.chapterId)) as Record<string, unknown> | undefined;
            if (!row) throw new SourceChapterWriteError("章节不存在", "NOT_FOUND");
            const current = this.mapSourceChapterRow(row);

            if (input.body !== undefined && (!input.body.trim() || input.body.length > 400000)) {
                throw new SourceChapterWriteError("原文不能为空，且不能超过 40 万字", "VALIDATION");
            }
            if (input.body !== undefined && input.body.length > MAX_CHAPTER_CHARS) {
                throw new SourceChapterWriteError(`单章原文 ${input.body.length} 字，单章不超过 ${MAX_CHAPTER_CHARS} 字（超限会被拒绝，不会截断，以免台词被吞）；请拆成多章`, "VALIDATION");
            }
            if (input.title !== undefined && (!input.title.trim() || [...input.title.trim()].length > 200)) {
                throw new SourceChapterWriteError("章节标题需为 1 到 200 字", "VALIDATION");
            }
            if (input.sourceFormat !== undefined && !SOURCE_CHAPTER_FORMATS.has(input.sourceFormat)) {
                throw new SourceChapterWriteError("素材类型无效（novel/script/storyboard）", "VALIDATION");
            }

            const nextBody = input.body === undefined ? current.body : input.body;
            const nextTitle = input.title === undefined ? current.title : input.title.trim();
            const nextFormat = input.sourceFormat === undefined ? current.sourceFormat : input.sourceFormat;
            // 幂等：没有任何有效字段变化 → 原样返回，不校验版本、不自增 revision。
            if (nextBody === current.body && nextTitle === current.title && nextFormat === current.sourceFormat) {
                this.db.exec("COMMIT");
                return { chapter: current, changed: false, affectedEpisodeIds: [] };
            }
            if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== current.revision) {
                throw new SourceChapterWriteError(`章节原文已被其他窗口修改（期望版本 ${input.expectedRevision}，当前 ${current.revision}）`, "CONFLICT");
            }
            if (input.expectedUpdatedAt !== undefined && String(input.expectedUpdatedAt) !== current.updatedAt) {
                throw new SourceChapterWriteError("章节原文已被其他窗口修改，请重新读取后再保存", "CONFLICT");
            }
            const bodyHash = crypto.createHash("sha256").update(nextBody).digest("hex");
            const updated = this.db.prepare(
                "UPDATE source_chapters SET body=?, body_hash=?, chars=?, title=?, source_format=?, revision=revision+1, updated_at=? WHERE id=? AND revision=? AND updated_at=?"
            ).run(nextBody, bodyHash, nextBody.length, nextTitle, nextFormat, now, current.id, current.revision, current.updatedAt);
            if (updated.changes !== 1) throw new SourceChapterWriteError("章节原文并发冲突，请重试", "CONFLICT");

            const affectedEpisodeIds: string[] = [];
            if (nextFormat !== current.sourceFormat) {
                // 素材类型是集级字段（影策 UpdateDramaEpisode）：按章编辑时同步到所有覆盖该章的集。
                const episodes = this.listDramaEpisodes(current.dramaId);
                for (const episode of episodes) {
                    if (!episode.chapterIds.includes(current.id)) continue;
                    this.db.prepare("UPDATE drama_episodes SET source_format=?, updated_at=? WHERE id=?").run(nextFormat, now, episode.id);
                    affectedEpisodeIds.push(episode.id);
                }
            }
            this.db.exec("COMMIT");
            return { chapter: this.getSourceChapter(current.id)!, changed: true, affectedEpisodeIds };
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /**
     * 本集覆盖的原著章节序号（1 起，升序去重）：drama_episodes.chapter_ids_json 的稳定 ID
     * → source_chapters.chapter_index。这是造型章节范围选图的唯一章序号真值源；
     * 老剧目没走新分集规划、chapter_ids_json 为空时返回 []，此时造型选图回退角色主图。
     */
    resolveEpisodeChapterNumbers(episodeId: string): number[] {
        const episode = this.getDramaEpisode(episodeId);
        if (!episode?.chapterIds?.length) return [];
        const byId = new Map(this.listSourceChapters(episode.dramaId).map((chapter) => [chapter.id, chapter.chapterIndex] as const));
        const numbers = episode.chapterIds.map((id) => byId.get(id)).filter((index): index is number => typeof index === "number");
        return [...new Set(numbers)].sort((left, right) => left - right);
    }

    /** 分集方式写游标状态；plan_done 后拒绝改（影策 UpdateDramaSettings 同款锁）。 */
    setEpisodePlanningMode(dramaId: string, episodeMode: string): void {
        const state = this.getEpisodePlanningState(dramaId);
        if (state?.planDone) throw new Error("分集已完成，不能修改分集方式");
        const now = new Date().toISOString();
        if (state) {
            this.db.prepare("UPDATE drama_episode_planning_state SET episode_mode=?, updated_at=? WHERE drama_id=?").run(episodeMode, now, dramaId);
        } else {
            this.db.prepare("INSERT INTO drama_episode_planning_state (drama_id, episode_mode, plan_cursor, plan_done, source_fingerprint, last_chapter_index, batch_chapters, batch_chars, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
                .run(dramaId, episodeMode, 0, 0, "", 0, 12, 30000, now);
        }
    }

    /**
     * 单事务批量建集：WHERE plan_cursor=? 做 CAS；ON CONFLICT DO NOTHING 保证幂等；
     * plan_done=1 拒绝写入；同一批重放返回 replayed=true 且不追加集、不推进游标。
     */
    applyPlanBatch(input: {
        dramaId: string;
        expectedCursor: number;
        lastChapterIndex: number;
        groups: readonly PlannedEpisode[];
        planJson: DramaProductionPlan;
        expectedUpdatedAt?: string;
    }): { episodes: DramaEpisode[]; nextCursor: number; planDone: boolean; replayed: boolean } {
        const now = new Date().toISOString();
        let nextCursor = 0;
        let planDone = 0;
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const state = this.getEpisodePlanningState(input.dramaId);
            if (!state) throw new Error("分集规划状态未初始化，请先预览分集");
            const existingByNumber = new Map(input.groups.map((group) => [group.episodeNumber, this.getDramaEpisodeByNumber(input.dramaId, group.episodeNumber)] as const));
            const isReplay = input.groups.length > 0 && input.groups.every((group) => {
                const episode = existingByNumber.get(group.episodeNumber);
                if (!episode) return false;
                return episode.title === group.title
                    && JSON.stringify([...episode.chapterIds].sort()) === JSON.stringify([...group.chapterIds].sort());
            });
            if (state.planCursor !== input.expectedCursor) {
                if (isReplay) {
                    this.db.exec("COMMIT");
                    return { episodes: input.groups.map((group) => existingByNumber.get(group.episodeNumber)!), nextCursor: state.planCursor, planDone: state.planDone, replayed: true };
                }
                throw new Error(`规划游标已变化（期望 ${input.expectedCursor}，当前 ${state.planCursor}），请重新预览后再建集`);
            }
            if (state.planDone) throw new Error("分集已完成，不能修改分集结果");
            if (state.lastChapterIndex !== input.lastChapterIndex) throw new Error("章节数已变化，请重新预览后再建集");
            if (input.expectedUpdatedAt) {
                const prior = this.db.prepare("SELECT updated_at FROM drama_projects WHERE folder_id=?").get(input.dramaId) as { updated_at?: string } | undefined;
                if (String(prior?.updated_at || "") !== input.expectedUpdatedAt) throw new Error("剧目规划已被其他窗口修改，请重新读取后再建集");
            }
            const maxCovered = input.groups.reduce((max, group) => group.chapterIndices.reduce((inner, index) => Math.max(inner, index), max), 0);
            nextCursor = Math.max(state.planCursor, maxCovered + 1);
            planDone = nextCursor > input.lastChapterIndex ? 1 : 0;
            for (const group of input.groups) {
                this.db.prepare(
                    "INSERT INTO drama_episodes (id, drama_id, episode_number, title, synopsis, full_plot, canvas_id, chapter_ids_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(drama_id, episode_number) DO NOTHING"
                ).run(`episode-${input.dramaId}-${group.episodeNumber}-${crypto.randomUUID().slice(0, 8)}`, input.dramaId, group.episodeNumber, group.title, group.synopsis, "", null, JSON.stringify(group.chapterIds), now, now);
            }
            this.db.prepare("UPDATE drama_projects SET production_plan_json=?, updated_at=? WHERE folder_id=?").run(JSON.stringify(input.planJson), now, input.dramaId);
            const changed = this.db.prepare("UPDATE drama_episode_planning_state SET plan_cursor=?, plan_done=?, updated_at=? WHERE drama_id=? AND plan_cursor=?")
                .run(nextCursor, planDone, now, input.dramaId, state.planCursor).changes;
            if (changed !== 1) throw new Error("规划游标并发冲突，请重试");
            this.db.exec("COMMIT");
        } catch (error) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw error; }
        return {
            episodes: input.groups.map((group) => this.getDramaEpisodeByNumber(input.dramaId, group.episodeNumber)!).filter(Boolean),
            nextCursor, planDone: planDone === 1, replayed: false,
        };
    }

    // ── drama_episodes ───────────────────────────────────────────
    // episode 主键是 id（nanoid），drama_id + episode_number 唯一。
    // upsertDramaEpisode 接受传入的 episode 对象，若 id 未填则随机生成；
    // 同 (drama_id, episode_number) 已存在时按 id 替换（保留原 id）。

    upsertDramaEpisode(input: { id?: string; dramaId: string; episodeNumber: number; title: string; synopsis: string; fullPlot?: string; sourceFormat?: string; sourceText?: string; chapterIds?: readonly string[]; canvasId?: string | null }): DramaEpisode {
        const now = new Date().toISOString();
        const id = input.id || `episode-${input.dramaId}-${input.episodeNumber}-${Math.random().toString(36).slice(2, 8)}`;
        const existing = this.getDramaEpisodeByNumber(input.dramaId, input.episodeNumber);
        const createdAt = existing?.createdAt || now;
        const canvasId = input.canvasId === undefined ? existing?.canvasId ?? null : input.canvasId;
        const fullPlot = input.fullPlot ?? "";
        // 原文两列未传时保留既有值：后续只改标题/画布不能把原文抹掉。
        const sourceFormat = input.sourceFormat === undefined ? existing?.sourceFormat ?? "" : input.sourceFormat;
        const sourceText = input.sourceText === undefined ? existing?.sourceText ?? "" : input.sourceText;
        if (existing) {
            this.db.prepare(
                "UPDATE drama_episodes SET title=?, synopsis=?, full_plot=?, source_format=?, source_text=?, canvas_id=?, updated_at=? WHERE id=?"
            ).run(input.title, input.synopsis, fullPlot, sourceFormat, sourceText, canvasId, now, existing.id);
            return this.getDramaEpisode(existing.id)!;
        }
        this.db.prepare(
            "INSERT INTO drama_episodes (id, drama_id, episode_number, title, synopsis, full_plot, source_format, source_text, chapter_ids_json, canvas_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(id, input.dramaId, input.episodeNumber, input.title, input.synopsis, fullPlot, sourceFormat, sourceText, JSON.stringify(input.chapterIds ?? []), canvasId, createdAt, now);
        return this.getDramaEpisode(id)!;
    }

    /** 读一批分集既有的制作阶段游标（episode_productions.draft_json.settings.productionStage）。 */
    listEpisodeProductionStages(episodeIds: readonly string[]): Record<string, { current?: string; done: string[] }> {
        const ids = episodeIds.filter(Boolean);
        if (!ids.length) return {};
        const placeholders = ids.map(() => "?").join(",");
        const rows = this.db.prepare(`SELECT episode_id, draft_json FROM episode_productions WHERE episode_id IN (${placeholders})`).all(...ids) as Array<{ episode_id: string; draft_json?: string | null }>;
        const out: Record<string, { current?: string; done: string[] }> = {};
        for (const row of rows) {
            try {
                const draft = row.draft_json ? JSON.parse(String(row.draft_json)) : {};
                const stage = draft?.settings?.productionStage;
                if (stage && typeof stage === "object") {
                    out[row.episode_id] = {
                        ...(typeof stage.current === "string" ? { current: stage.current } : {}),
                        done: Array.isArray(stage.done) ? stage.done.map(String) : [],
                    };
                }
            } catch { /* 坏数据当没游标 */ }
        }
        return out;
    }

    /**
     * 分集六段进度的证据计数：制作稿镜/段/关键帧/资产绑定、画布逐段成片、整集成片。
     * 游标（listEpisodeProductionStages）缺失时由 stage-contract 用它派生阶段，界面不再各自猜。
     */
    listEpisodeProductionSignals(episodeIds: readonly string[], verifySelectedOutputs?: (canvasId: string) =>
        readonly { nodeId: string; segmentId: string; state: import("./canvas/h3-run-planner.js").H3SelectedOutputState }[]
    ): Record<string, EpisodeProductionSignals> {
        const ids = episodeIds.filter(Boolean);
        if (!ids.length) return {};
        const placeholders = ids.map(() => "?").join(",");
        const episodes = this.db.prepare(`SELECT id, canvas_id, final_resource FROM drama_episodes WHERE id IN (${placeholders})`).all(...ids) as Array<{ id: string; canvas_id?: string | null; final_resource?: string | null }>;
        const canvasIds = episodes.map((episode) => String(episode.canvas_id || "")).filter(Boolean);
        const clipRows = canvasIds.length
            ? this.db.prepare(`SELECT n.project_id AS canvasId, n.node_id AS nodeId, json_extract(s.value, '$.id') AS segmentId,
                COALESCE(NULLIF(json_extract(s.value, '$.productionClipProjection.targetId'), ''), json_extract(s.value, '$.id')) AS targetId,
                json_extract(s.value, '$.productionClipProjection.targetId') AS projectedId,
                json_extract(n.node_json, '$.metadata.productionOwnerKind') AS ownerKind,
                json_extract(n.node_json, '$.metadata.productionOwnerId') AS ownerId,
                CASE WHEN trim(COALESCE(json_extract(s.value, '$.prompt'), ''), char(9,10,13,32)) <> '' AND trim(COALESCE(json_extract(s.value, '$.prompt'), ''), char(9,10,13,32)) NOT LIKE 'DRAFT — prompt assembly failed%' AND COALESCE(json_extract(s.value, '$.inputOutdated'), 0) = 0 THEN 1 ELSE 0 END AS hasPrompt,
                CASE WHEN m.storage_key IS NOT NULL OR EXISTS (
                    SELECT 1 FROM json_each(s.value, '$.results') r JOIN media_files old
                    ON old.storage_key = (CASE WHEN r.type = 'object' THEN r.value ->> 'storageKey' END) AND old.mime_type LIKE 'video/%'
                ) THEN 1 ELSE 0 END AS hasArchivedVideo
                FROM canvas_nodes n JOIN json_each(n.node_json, '$.metadata.segments') s
                LEFT JOIN media_files m ON m.storage_key = json_extract(s.value, '$.resultStorageKey') AND m.mime_type LIKE 'video/%'
                WHERE n.project_id IN (SELECT value FROM json_each(?))
                    AND instr(COALESCE(json_extract(n.node_json, '$.type'), ''), 'minimax') > 0
                    AND COALESCE(json_extract(n.node_json, '$.metadata.productionArchiveLabel'), '') = ''`).all(JSON.stringify(canvasIds)) as Array<{
                        canvasId: string; nodeId: string; segmentId: string; targetId: string; projectedId?: string; ownerKind?: string; ownerId?: string; hasPrompt: number; hasArchivedVideo: number;
                    }>
            : [];
        const clipsByCanvas = new Map<string, typeof clipRows>();
        for (const row of clipRows) {
            const rows = clipsByCanvas.get(row.canvasId);
            if (rows) rows.push(row);
            else clipsByCanvas.set(row.canvasId, [row]);
        }
        const draftRows = this.db.prepare(`SELECT episode_id, draft_json FROM episode_productions WHERE episode_id IN (${placeholders})`).all(...ids) as Array<{ episode_id: string; draft_json?: string | null }>;
        const out: Record<string, EpisodeProductionSignals> = {};
        const draftByEpisode = new Map(draftRows.map(row => [row.episode_id, row]));
        const countArchivedAssets = this.db.prepare("SELECT count(*) AS total FROM json_each(?) a WHERE EXISTS (SELECT 1 FROM media_files m WHERE m.storage_key = a.value)");
        for (const episode of episodes) {
            const draftRow = draftByEpisode.get(episode.id);
            let draft: Record<string, any> = {};
            try { draft = draftRow?.draft_json ? JSON.parse(String(draftRow.draft_json)) : {}; } catch { draft = {}; }
            const source = (draft?.director?.source || {}) as Record<string, any>;
            const segments = Array.isArray(source.segments) ? source.segments : [];
            const currentIds = new Set(segments.map((segment: Record<string, unknown>) => String(segment.id || "")).filter(Boolean));
            const canvasId = String(episode.canvas_id || "");
            const owned = (clipsByCanvas.get(canvasId) || []).filter(clip => (!clip.ownerKind || clip.ownerKind === "episode")
                && (!clip.ownerId || clip.ownerId === episode.id));
            const clips = owned.filter(clip => currentIds.has(clip.targetId));
            const key = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);
            const addresses = new Map<string, number>(), claims = new Map<string, number>();
            for (const clip of owned) {
                const address = key(clip.nodeId, clip.segmentId);
                addresses.set(address, (addresses.get(address) || 0) + 1);
                if (clip.projectedId) claims.set(clip.projectedId, (claims.get(clip.projectedId) || 0) + 1);
            }
            // An archive can survive an edit; only one unambiguous formal carrier can deliver that target.
            const live = clips.filter(clip => clip.projectedId && claims.get(clip.projectedId) === 1 && addresses.get(key(clip.nodeId, clip.segmentId)) === 1);
            const count = (rows: typeof clips, field: "hasPrompt" | "hasArchivedVideo") =>
                new Set(rows.filter(clip => clip[field]).map(clip => clip.targetId)).size;
            const selectedOutputs = new Map(clips.some(clip => clip.hasArchivedVideo) && verifySelectedOutputs
                ? verifySelectedOutputs(canvasId).map(row => [key(row.nodeId, row.segmentId), row.state] as const) : []);
            const currentVideoIds = new Set(live.filter(clip => selectedOutputs.get(key(clip.nodeId, clip.segmentId)) === "current").map(clip => clip.targetId));
            const reviewVideoIds = new Set(live.filter(clip => !currentVideoIds.has(clip.targetId) &&
                selectedOutputs.get(key(clip.nodeId, clip.segmentId)) === "unverified").map(clip => clip.targetId));
            const assetKeys = Object.values(draft?.director?.assets || {}).flatMap((asset: any) => typeof asset?.storageKey === "string" && asset.storageKey ? [asset.storageKey] : []);
            const archivedAssets = assetKeys.length ? Number(countArchivedAssets.get(JSON.stringify(assetKeys))?.total || 0) : 0;
            out[episode.id] = {
                shots: Array.isArray(source.shots) ? source.shots.length : 0,
                segments: segments.length,
                videoClips: currentVideoIds.size,
                archivedVideoClips: count(clips, "hasArchivedVideo"),
                reviewVideoClips: reviewVideoIds.size,
                promptClips: count(live, "hasPrompt"),
                keyframesSkipped: draft?.settings?.storyboardImageMode === "skip",
                keyframes: draft?.keyframes && typeof draft.keyframes === "object" ? Object.keys(draft.keyframes).length : 0,
                assets: archivedAssets,
                hasFinal: Boolean(episode.final_resource || draft?.director?.workflow?.finalResource?.storageKey),
            };
        }
        return out;
    }

    updateDramaEpisode(id: string, patch: { episodeNumber?: number; title?: string; synopsis?: string; fullPlot?: string; sourceFormat?: string; sourceText?: string; canvasId?: string | null }): DramaEpisode | null {        const existing = this.getDramaEpisode(id);
        if (!existing) return null;
        const nextNumber = patch.episodeNumber ?? existing.episodeNumber;
        const nextTitle = patch.title ?? existing.title;
        const nextSynopsis = patch.synopsis ?? existing.synopsis;
        const nextFullPlot = patch.fullPlot ?? existing.fullPlot;
        const nextSourceFormat = patch.sourceFormat ?? existing.sourceFormat;
        const nextSourceText = patch.sourceText ?? existing.sourceText;
        const nextCanvasId = patch.canvasId === undefined ? existing.canvasId : patch.canvasId;
        const conflict = this.getDramaEpisodeByNumber(existing.dramaId, nextNumber);
        if (conflict && conflict.id !== id) throw new Error(`分集编号已存在: ${existing.dramaId}/${nextNumber}`);
        if (nextCanvasId) {
            const canvasConflict = this.getDramaEpisodeByCanvasId(nextCanvasId);
            if (canvasConflict && canvasConflict.id !== id) throw new Error(`画布已绑定到分集: ${canvasConflict.id}`);
        }
        this.db.prepare(
            "UPDATE drama_episodes SET episode_number=?, title=?, synopsis=?, full_plot=?, source_format=?, source_text=?, canvas_id=?, updated_at=? WHERE id=?"
        ).run(nextNumber, nextTitle, nextSynopsis, nextFullPlot, nextSourceFormat, nextSourceText, nextCanvasId, new Date().toISOString(), id);
        return this.getDramaEpisode(id);
    }

    getDramaEpisode(id: string): DramaEpisode | null {
        const row = this.db.prepare("SELECT * FROM drama_episodes WHERE id = ?").get(id) as Record<string, unknown> | undefined;
        return row ? this.mapDramaEpisodeRow(row) : null;
    }

    getDramaEpisodeByNumber(dramaId: string, episodeNumber: number): DramaEpisode | null {
        const row = this.db.prepare("SELECT * FROM drama_episodes WHERE drama_id = ? AND episode_number = ?").get(dramaId, episodeNumber) as Record<string, unknown> | undefined;
        return row ? this.mapDramaEpisodeRow(row) : null;
    }

    getDramaEpisodeByCanvasId(canvasId: string): DramaEpisode | null {
        const row = this.db.prepare("SELECT * FROM drama_episodes WHERE canvas_id = ?").get(canvasId) as Record<string, unknown> | undefined;
        return row ? this.mapDramaEpisodeRow(row) : null;
    }

    listDramaEpisodes(dramaId: string): DramaEpisode[] {
        const rows = this.db.prepare("SELECT * FROM drama_episodes WHERE drama_id = ? ORDER BY episode_number ASC").all(dramaId) as Array<Record<string, unknown>>;
        return rows.map((row) => this.mapDramaEpisodeRow(row));
    }

    /** Status needs ownership and archive state only, never the draft JSON or Shot counts. */
    activeEpisodeIds(dramaId: string): Set<string> {
        const rows = this.db.prepare(`SELECT e.id FROM drama_episodes e
            LEFT JOIN episode_productions p ON p.episode_id=e.id
            WHERE e.drama_id=? AND (p.archived_at IS NULL OR p.archived_at='')`).all(dramaId);
        return new Set(rows.map(row => String(row.id)));
    }

    /**
     * 分集制作稿摘要：全剧自动编排用。老剧目从影策迁移过来时没有流水线作业历史，
     * 若只看 jobs 就会被当成「缺改编拆镜」整集重跑，把已有成片覆盖掉。
     * 这里给出每集是否已有实质制作稿（镜头数）与发布版本，作为「已完成」判据。
     */
    listEpisodeProductionSummaries(dramaId: string): Record<string, { shots: number; segments: number; revision: number; publishedVersion: number; archived: boolean }> {
        const rows = this.db.prepare(`SELECT e.id AS episode_id,
            COALESCE(json_array_length(json_extract(p.draft_json, '$.director.source.shots')), 0) AS shots,
            COALESCE(json_array_length(json_extract(p.draft_json, '$.director.source.segments')), 0) AS segments,
            COALESCE(p.revision, 0) AS revision,
            COALESCE(p.published_version, 0) AS published_version,
            p.archived_at AS archived_at
            FROM drama_episodes e LEFT JOIN episode_productions p ON p.episode_id = e.id
            WHERE e.drama_id = ?`).all(dramaId) as Array<Record<string, unknown>>;
        const result: Record<string, { shots: number; segments: number; revision: number; publishedVersion: number; archived: boolean }> = {};
        for (const row of rows) {
            result[String(row.episode_id)] = {
                shots: Number(row.shots || 0),
                segments: Number(row.segments || 0),
                revision: Number(row.revision || 0),
                publishedVersion: Number(row.published_version || 0),
                archived: Boolean(row.archived_at),
            };
        }
        return result;
    }

    listDramaEpisodeSummaries(dramaId: string, page = 1, pageSize = 20) {
        const total = Number((this.db.prepare("SELECT COUNT(*) AS count FROM drama_episodes WHERE drama_id = ?").get(dramaId) as { count: number }).count);
        const normalizedPage = Math.max(1, Math.floor(page));
        const normalizedPageSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
        const rows = this.db.prepare(`SELECT id, drama_id, episode_number, title, synopsis, canvas_id, created_at, updated_at
            FROM drama_episodes WHERE drama_id = ? ORDER BY episode_number ASC LIMIT ? OFFSET ?`)
            .all(dramaId, normalizedPageSize, (normalizedPage - 1) * normalizedPageSize) as Array<Record<string, unknown>>;
        return {
            total, page: normalizedPage, pageSize: normalizedPageSize,
            episodes: rows.map((row) => ({
                id: String(row.id), dramaId: String(row.drama_id), episodeNumber: Number(row.episode_number),
                title: String(row.title || ""), synopsis: String(row.synopsis || ""),
                canvasId: row.canvas_id ? String(row.canvas_id) : null,
                createdAt: String(row.created_at), updatedAt: String(row.updated_at),
            })),
        };
    }

    /**
     * 删集的服务端权威判定（影策 repository_drama.go:288 dramaEpisodeHasVideo 同口径）。
     * 只读本集既有的真值：succeeded 的 video/render 流水线作业 = 分镜视频/成片，
     * episode_productions 制作稿里的 director.workflow.finalResource = 成片，
     * episode_production_versions / published_version / archived_at = 历史版本。
     * 不写第二份副本，也不拿剧目级 stage 代替本集事实；客户端初判仅供参考。
     */
    dramaEpisodeDeleteGuard(episode: DramaEpisode): {
        episodeNumber: number;
        confirmText: string;
        required: boolean;
        reasons: string[];
        stats: { videoJobs: number; finalResource: boolean; versions: number; publishedVersion: number; archived: boolean };
    } {
        const episodeId = episode.id;
        const videoJobs = Number((this.db.prepare("SELECT COUNT(*) AS count FROM drama_pipeline_jobs WHERE episode_id=? AND status='succeeded' AND kind IN ('video','render')").get(episodeId) as { count?: number } | undefined)?.count || 0);
        const versions = Number((this.db.prepare("SELECT COUNT(*) AS count FROM episode_production_versions WHERE episode_id=?").get(episodeId) as { count?: number } | undefined)?.count || 0);
        const production = this.db.prepare("SELECT draft_json, published_json, published_version, archived_at FROM episode_productions WHERE episode_id=?").get(episodeId) as { draft_json?: string | null; published_json?: string | null; published_version?: number | null; archived_at?: string | null } | undefined;
        const finalResourceKey = (json: unknown): string => {
            try {
                const doc = JSON.parse(String(json || "{}")) as { director?: { workflow?: { finalResource?: { storageKey?: unknown; key?: unknown } } } };
                const resource = doc?.director?.workflow?.finalResource;
                return String(resource?.storageKey || resource?.key || "");
            } catch { return ""; }
        };
        const finalResource = Boolean(finalResourceKey(production?.draft_json) || finalResourceKey(production?.published_json));
        const publishedVersion = Number(production?.published_version || 0);
        const archived = Boolean(production?.archived_at);
        const reasons: string[] = [];
        if (videoJobs > 0) reasons.push(`已生成 ${videoJobs} 段分镜视频`);
        if (finalResource) reasons.push("已有成片");
        if (archived) reasons.push("成片已归档");
        if (publishedVersion > 0) reasons.push(`已发布 v${publishedVersion}`);
        if (versions > 0) reasons.push(`有 ${versions} 个历史版本`);
        const confirmText = `第 ${episode.episodeNumber} 集`;
        return {
            episodeNumber: episode.episodeNumber, confirmText,
            required: reasons.length > 0, reasons,
            stats: { videoJobs, finalResource, versions, publishedVersion, archived },
        };
    }

    /**
     * 删除分集（影策 drama_editing.go:83-164 的本地等价，收窄到数据安全部分）：
     * ① 同事务取消在途作业；② 集号连续前移；③ 若该集独占的章节仍被规划游标计为已覆盖，
     * 把 plan_cursor 回退到其中最小章序号、清 plan_done，让「按原文批量建集」可重新规划这些章节。
     * 注意：改集号是有用户可见后果的操作，确认文案由调用方（server.ts）按 dramaEpisodeDeleteGuard 负责。
     */
    deleteDramaEpisode(id: string): number {
        const owned = !this.db.isTransaction;
        if (owned) this.db.exec("BEGIN IMMEDIATE");
        try {
            const target = this.db.prepare("SELECT drama_id, episode_number, chapter_ids_json FROM drama_episodes WHERE id=?")
                .get(id) as { drama_id: string; episode_number: number; chapter_ids_json?: string } | undefined;
            if (!target) {
                if (owned) this.db.exec("COMMIT");
                return 0;
            }
            const dramaId = String(target.drama_id);
            const number = Number(target.episode_number);
            const chapterIds: string[] = (() => {
                try {
                    const parsed = JSON.parse(String(target.chapter_ids_json || "[]"));
                    return Array.isArray(parsed) ? parsed.map(String) : [];
                } catch { return []; }
            })();
            // 删除前先算出「独占章节」：这些章只在本集出现，删除后应退回规划池。
            const otherCovered = new Set<string>();
            for (const row of this.db.prepare("SELECT chapter_ids_json FROM drama_episodes WHERE drama_id=? AND id<>?").all(dramaId, id) as Array<{ chapter_ids_json?: string }>) {
                try {
                    const parsed = JSON.parse(String(row.chapter_ids_json || "[]"));
                    if (Array.isArray(parsed)) for (const value of parsed) otherCovered.add(String(value));
                } catch { /* 坏 JSON 当空，不让删除卡死 */ }
            }
            const exclusive = chapterIds.filter(chapterId => !otherCovered.has(chapterId));

            const deleted = Number(this.db.prepare("DELETE FROM drama_episodes WHERE id = ?").run(id).changes);
            if (deleted) {
                const now = new Date().toISOString();
                // 在途作业立刻终结（failed 行保留历史语义，活动视图按 episode_id 过滤）。
                this.db.prepare("UPDATE drama_pipeline_jobs SET status='canceled', error='EPISODE_DELETED', task_id=NULL, finished_at=?, updated_at=? WHERE episode_id=? AND status IN ('queued','running')")
                    .run(now, now, id);
                // 集号连续前移。两段更新避开 UNIQUE(drama_id, episode_number) 的瞬时冲突：
                // 先把后续集号取负，再统一 -n-1 落回 n-1。
                this.db.prepare("UPDATE drama_episodes SET episode_number=-episode_number, updated_at=? WHERE drama_id=? AND episode_number>?")
                    .run(now, dramaId, number);
                this.db.prepare("UPDATE drama_episodes SET episode_number=-episode_number-1, updated_at=? WHERE drama_id=? AND episode_number<0")
                    .run(now, dramaId);
                // 独占章节退回：plan_cursor 回退到最小章序号、plan_done 复位，允许下轮重新规划。
                if (exclusive.length) {
                    const state = this.getEpisodePlanningState(dramaId);
                    if (state) {
                        const chapters = this.listSourceChapters(dramaId);
                        const indices = chapters.filter(chapter => exclusive.includes(chapter.id)).map(chapter => chapter.chapterIndex);
                        const rewindTo = indices.length ? Math.min(...indices) : state.planCursor;
                        if (rewindTo > 0 && rewindTo < state.planCursor) {
                            this.db.prepare("UPDATE drama_episode_planning_state SET plan_cursor=?, plan_done=0, updated_at=? WHERE drama_id=?")
                                .run(rewindTo, now, dramaId);
                        }
                    }
                }
            }
            if (owned) this.db.exec("COMMIT");
            return deleted;
        } catch (error) {
            if (owned && this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /** 成片真列为空的老数据回退到制作稿 JSON（不迁移、不写回，避免双真值）。 */
    finalFromProduction(episodeId: string): { resource: string; stale: boolean; srt: string } {
        try {
            const production = this.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as { draft_json?: string } | undefined;
            const doc = JSON.parse(String(production?.draft_json || "{}")) as { director?: { workflow?: { finalResource?: Record<string, unknown> } } };
            const final = doc?.director?.workflow?.finalResource || {};
            return {
                resource: String(final.storageKey || final.key || ""),
                stale: final.stale === true,
                srt: String(final.subtitleSrt || ""),
            };
        } catch { return { resource: "", stale: false, srt: "" }; }
    }

    private mapDramaEpisodeRow(row: Record<string, unknown>): DramaEpisode {
        const legacyFinal = this.finalFromProduction(String(row.id));
        let chapterIds: string[] = [];
        try {
            const parsed = JSON.parse(String(row.chapter_ids_json || "[]"));
            if (Array.isArray(parsed)) chapterIds = parsed.map(String);
        } catch { /* 坏数据当空，不挡住分集读取 */ }
        return {
            id: String(row.id),
            dramaId: String(row.drama_id),
            episodeNumber: Number(row.episode_number),
            title: String(row.title || ""),
            synopsis: String(row.synopsis || ""),
            fullPlot: String(row.full_plot || ""),
            sourceFormat: String(row.source_format || ""),
            sourceText: String(row.source_text || ""),
            canvasId: row.canvas_id ? String(row.canvas_id) : null,
            finalResource: String(row.final_resource || "") || legacyFinal.resource,
            finalStale: Number(row.final_stale || 0) === 1 || legacyFinal.stale,
            subtitleSrt: String(row.subtitle_srt || "") || legacyFinal.srt,
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
            chapterIds,
        };
    }

    deleteCanvasFolder(id: string): number {
        // 画布普通文件夹才允许从这里删除；短剧项目由 deleteDramaProject 显式删除。
        if (this.isDramaProject(id)) return 0;
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const deleted = Number(this.db.prepare("DELETE FROM canvas_folders WHERE id = ?").run(id).changes);
            this.db.exec("COMMIT");
            return deleted;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    isDramaProject(id: string): boolean {
        return Boolean(this.db.prepare("SELECT 1 FROM drama_projects WHERE folder_id = ?").get(id));
    }

    listDramaCanvasIds(id: string): string[] {
        const rows = this.db.prepare(`
            SELECT canvas_id AS id FROM drama_episodes WHERE drama_id=? AND canvas_id IS NOT NULL
            UNION SELECT shared_asset_canvas_id AS id FROM drama_projects WHERE folder_id=? AND shared_asset_canvas_id IS NOT NULL
            UNION SELECT c.canvas_id AS id FROM drama_scene_canvases c JOIN drama_scene_instances s ON s.id=c.scene_id WHERE s.drama_id=?
        `).all(id, id, id) as Array<{ id: string }>;
        return rows.map((row) => String(row.id));
    }

    deleteDramaProject(id: string, freeCanvasIds: string[] = []): number {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (!this.isDramaProject(id)) {
                this.db.exec("COMMIT");
                return 0;
            }
            const requestedCanvasIds = [...new Set(freeCanvasIds.filter((canvasId) => typeof canvasId === "string" && canvasId.length > 0))];
            for (const canvasId of requestedCanvasIds) {
                const belongsToOtherDrama = this.db.prepare(`
                    SELECT 1 FROM drama_episodes WHERE canvas_id=? AND drama_id<>?
                    UNION SELECT 1 FROM drama_projects WHERE shared_asset_canvas_id=? AND folder_id<>?
                    UNION SELECT 1 FROM drama_scene_canvases c JOIN drama_scene_instances s ON s.id=c.scene_id WHERE c.canvas_id=? AND s.drama_id<>?
                `).get(canvasId, id, canvasId, id, canvasId, id);
                if (belongsToOtherDrama) throw new Error(`画布属于其他剧目，不能随当前剧目删除: ${canvasId}`);
            }
            const uniqueCanvasIds = [...new Set([...this.listDramaCanvasIds(id), ...requestedCanvasIds])];
            // 这些历史表的 project_id/drama_id 没有外键，删画布不会级联；必须先取集 ID 再统一清掉，
            // 否则剧目删了但生成日志/任务/原文/观测记录还在，目录和队列里能看到孤儿记录。
            const episodeIds = (this.db.prepare("SELECT id FROM drama_episodes WHERE drama_id=?").all(id) as Array<{ id: string }>)
                .map((row) => String(row.id));
            if (uniqueCanvasIds.length) {
                const marks = uniqueCanvasIds.map(() => "?").join(",");
                this.db.prepare(`DELETE FROM generation_logs WHERE project_id IN (${marks})`).run(...uniqueCanvasIds);
                // tasks 上的 production_task_bindings 有 ON DELETE CASCADE，随任务一起清。
                this.db.prepare(`DELETE FROM tasks WHERE project_id IN (${marks})`).run(...uniqueCanvasIds);
                this.db.prepare(`DELETE FROM mcp_observability_events WHERE project_id IN (${marks})`).run(...uniqueCanvasIds);
                this.db.prepare(`DELETE FROM production_clip_source_dependencies WHERE source_project_id IN (${marks})`).run(...uniqueCanvasIds);
            }
            this.db.prepare("DELETE FROM source_chapters WHERE drama_id=?").run(id);
            if (episodeIds.length) {
                const marks = episodeIds.map(() => "?").join(",");
                this.db.prepare(`DELETE FROM drama_asset_adoptions_legacy_archive WHERE episode_id IN (${marks})`).run(...episodeIds);
            }
            const deleted = Number(this.db.prepare("DELETE FROM canvas_folders WHERE id = ?").run(id).changes);
            const deleteCanvas = this.db.prepare("DELETE FROM canvas_projects WHERE id=?");
            for (const canvasId of uniqueCanvasIds) deleteCanvas.run(canvasId);
            // 级联清理全自动流水线记录：剧目删了却留着 running 流水线会后台空转（pause 时报 404）。
            this.db.prepare("DELETE FROM drama_pipeline_jobs WHERE drama_id=?").run(id);
            this.db.prepare("DELETE FROM drama_pipeline_events WHERE drama_id=?").run(id);
            this.db.prepare("DELETE FROM drama_pipelines WHERE drama_id=?").run(id);
            this.db.exec("COMMIT");
            return deleted;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    private canvasProjectView(project: Record<string, unknown> | null): CanvasProject | null {
        if (!project) return null;
        try { return resolveProjectAssets(this, stripCanvasLocalViewState(project, { clone: false }) as CanvasProject); } catch { return null; }
    }

    getCanvasProject(id: string): CanvasProject | null {
        return withProjectRead(this.db, () => {
            const signature = this.projectReadSignature(id);
            const cached = this.projectReadCache.get(id);
            if (cached && signature && cached.signature === signature) return this.canvasProjectView(JSON.parse(cached.json));
            const raw = readRawProject(this.db, id);
            const project = this.canvasProjectView(raw);
            if (project && signature) {
                if (this.projectReadCache.size >= 4) {
                    const oldest = this.projectReadCache.keys().next().value;
                    if (oldest !== undefined) this.projectReadCache.delete(oldest);
                }
                this.projectReadCache.set(id, { signature, json: JSON.stringify(raw) });
            }
            return project;
        });
    }

    /** 画布读取缓存的判活签名：头数据里的 revision/updatedAt 加节点与连线数量。 */
    private projectReadSignature(id: string): string {
        const row = this.db.prepare("SELECT data_json,node_count,connection_count FROM canvas_projects WHERE id=?").get(id) as
            { data_json: string; node_count: number; connection_count: number } | undefined;
        if (!row) return "";
        let header: Record<string, unknown> = {};
        try { header = JSON.parse(String(row.data_json)) as Record<string, unknown>; } catch { return ""; }
        return `${String(header.revision ?? "")}|${String(header.updatedAt ?? "")}|${row.node_count}|${row.connection_count}`;
    }

    /** 写画布后立刻失效缓存，避免同一请求里读到提交前的快照。 */
    private invalidateProjectReadCache(id: string) { this.projectReadCache.delete(id); }

    getProductionLayoutPlan(projectId: string): ProductionLayoutPlan | null {
        const row = this.db.prepare("SELECT plan_json FROM production_layout_plans WHERE project_id=?").get(projectId) as { plan_json: string } | undefined;
        return row ? productionLayoutPlanSchema.parse(JSON.parse(row.plan_json)) : null;
    }

    saveProductionLayoutPlan(projectId: string, plan: ProductionLayoutPlan): void {
        const parsed = productionLayoutPlanSchema.parse(plan);
        if (parsed.canvasId !== projectId) throw new Error("布局计划画布归属不一致");
        const existing = this.getProductionLayoutPlan(projectId);
        if (existing?.planHash === parsed.planHash) return;
        this.db.prepare(`INSERT INTO production_layout_plans (project_id, plan_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET plan_json=excluded.plan_json, updated_at=excluded.updated_at`)
            .run(projectId, JSON.stringify(parsed), new Date().toISOString());
    }

    getProductionPreparationLayout(operationId: string): { plan: ProductionLayoutPlan; receipt: ProductionLayoutReceipt; expectedCanvasRevision: number } | null {
        const row = this.db.prepare("SELECT layout_plan_json, layout_receipt_json FROM production_preparations WHERE operation_id=?").get(operationId) as { layout_plan_json: string | null; layout_receipt_json: string | null } | undefined;
        if (!row?.layout_plan_json || !row.layout_receipt_json) return null;
        const frozen = JSON.parse(row.layout_receipt_json) as { receipt: ProductionLayoutReceipt; expectedCanvasRevision: number };
        return { plan: productionLayoutPlanSchema.parse(JSON.parse(row.layout_plan_json)), receipt: frozen.receipt, expectedCanvasRevision: frozen.expectedCanvasRevision };
    }

    freezeProductionPreparationLayout(operationId: string, expectedCanvasRevision: number, plan: ProductionLayoutPlan, receipt: ProductionLayoutReceipt) {
        const parsed = productionLayoutPlanSchema.parse(plan);
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const preparation = this.db.prepare("SELECT layout_plan_json, layout_receipt_json FROM production_preparations WHERE operation_id=?").get(operationId) as { layout_plan_json: string | null; layout_receipt_json: string | null } | undefined;
            if (!preparation) throw new Error("找不到待提交的布局准备操作");
            if (preparation.layout_plan_json) {
                const prior = this.getProductionPreparationLayout(operationId)!;
                this.db.exec("COMMIT");
                return { ...prior, replayed: true };
            }
            if (this.getCanvasProjectRevision(parsed.canvasId) !== expectedCanvasRevision) throw new Error("画布版本已变化，须按原 operationId 重新读取并恢复准备");
            this.saveProductionLayoutPlan(parsed.canvasId, parsed);
            this.db.prepare("UPDATE production_preparations SET layout_plan_json=?, layout_receipt_json=? WHERE operation_id=?")
                .run(JSON.stringify(parsed), JSON.stringify({ receipt, expectedCanvasRevision }), operationId);
            this.db.exec("COMMIT");
            return { plan: parsed, receipt, expectedCanvasRevision, replayed: false };
        } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    }

    getCanvasProjectRevision(id: string): number | null {
        const row = this.db.prepare("SELECT CASE WHEN json_valid(data_json) THEN COALESCE(json_extract(data_json, '$.revision'), 0) END AS revision FROM canvas_projects WHERE id = ?").get(id) as { revision?: number | null } | undefined;
        return row?.revision === undefined || row.revision === null ? null : Number(row.revision);
    }

    listPluginDeclarations(): PluginDeclaration[] {
        const rows = this.db.prepare("SELECT * FROM plugin_declarations ORDER BY id").all() as Array<Record<string, unknown>>;
        return rows.flatMap((row) => {
            try {
                const tools = JSON.parse(String(row.tools_json || "[]"));
                return [{ id: String(row.id), name: String(row.name), version: String(row.version), enabled: Boolean(row.enabled), tools: Array.isArray(tools) ? tools : [], updatedAt: String(row.updated_at) }];
            } catch { return []; }
        });
    }

    replacePluginDeclarations(declarations: PluginDeclaration[]): PluginDeclaration[] {
        const now = new Date().toISOString();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const upsert = this.db.prepare("INSERT INTO plugin_declarations (id, name, version, enabled, tools_json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, enabled=excluded.enabled, tools_json=excluded.tools_json, updated_at=excluded.updated_at");
            for (const declaration of declarations) {
                if (!declaration?.id) continue;
                upsert.run(declaration.id, declaration.name || declaration.id, declaration.version || "0.0.0", declaration.enabled ? 1 : 0, JSON.stringify(declaration.tools || []), declaration.updatedAt || now);
            }
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
        return this.listPluginDeclarations();
    }

    // ── workflow_configs ─────────────────────────────────────────────────

    getWorkflowConfig(name: string): WorkflowConfigRow | null {
        const row = this.db.prepare("SELECT * FROM workflow_configs WHERE name = ?").get(name) as Record<string, unknown> | undefined;
        if (!row) return null;
        try {
            return {
                name: String(row.name),
                title: String(row.title || ''),
                backend: String(row.backend || ''),
                description: String(row.description || ''),
                operation: String(row.operation || ''),
                fieldsJson: String(row.fields_json || '[]'),
                mediaInputsJson: String(row.media_inputs_json || '{}'),
                miniCardsJson: String(row.mini_cards_json || '{}'),
                runningHubProfileId: String(row.runninghub_profile_id || ''),
                runTarget: String(row.run_target || 'local'),
                outputNodesJson: String(row.output_nodes_json ?? ''),
                previewNodeId: String(row.preview_node_id ?? ''),
                durationTargetJson: String(row.duration_target_json ?? ''),
                updatedAt: String(row.updated_at),
            };
        } catch { return null; }
    }

    /** Resolve persisted field IDs against stored workflow definitions so log labels survive workflow routing/version changes. */
    getWorkflowFieldDefinitionsByIds(ids: string[]): Array<{ workflowName: string; field: WorkflowField }> {
        const requested = new Set(ids.filter((id) => typeof id === "string" && id));
        if (!requested.size) return [];
        const rows = this.db.prepare("SELECT name, fields_json FROM workflow_configs").all() as Array<{ name: string; fields_json: string }>;
        const matches = new Map<string, Map<string, { workflowName: string; field: WorkflowField }>>();
        for (const row of rows) {
            let fields: unknown;
            try { fields = JSON.parse(row.fields_json || "[]"); } catch { continue; }
            if (!Array.isArray(fields)) continue;
            for (const candidate of fields) {
                if (!candidate || typeof candidate !== "object") continue;
                const field = candidate as WorkflowField;
                if (!requested.has(field.id)) continue;
                const signature = JSON.stringify([field.name || "", field.input || "", field.node || "", field.type || ""]);
                let definitions = matches.get(field.id);
                if (!definitions) {
                    definitions = new Map();
                    matches.set(field.id, definitions);
                }
                if (!definitions.has(signature)) definitions.set(signature, { workflowName: row.name, field });
            }
        }
        return [...requested].flatMap((id) => {
            const definitions = matches.get(id);
            // A field ID reused for conflicting definitions has no trustworthy display name.
            return definitions?.size === 1 ? [...definitions.values()] : [];
        });
    }

    upsertWorkflowConfig(name: string, config: {
        title?: string; backend?: string; description?: string; operation?: string;
        fieldsJson?: string; mediaInputsJson?: string; miniCardsJson?: string;
        runningHubProfileId?: string; runTarget?: string; outputNodesJson?: string; previewNodeId?: string;
        durationTargetJson?: string;
    }): void {
        const now = new Date().toISOString();
        const existing = this.getWorkflowConfig(name);
        this.db.prepare(`
            INSERT INTO workflow_configs (name, title, backend, description, operation, fields_json, media_inputs_json, mini_cards_json, runninghub_profile_id, run_target, output_nodes_json, preview_node_id, duration_target_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                title = excluded.title, backend = excluded.backend, description = excluded.description,
                operation = excluded.operation, fields_json = excluded.fields_json,
                media_inputs_json = excluded.media_inputs_json, mini_cards_json = excluded.mini_cards_json,
                runninghub_profile_id = excluded.runninghub_profile_id,
                run_target = excluded.run_target,
                output_nodes_json = excluded.output_nodes_json,
                preview_node_id = excluded.preview_node_id,
                duration_target_json = excluded.duration_target_json,
                updated_at = excluded.updated_at
        `).run(
            name,
            config.title ?? existing?.title ?? '',
            config.backend ?? existing?.backend ?? '',
            config.description ?? existing?.description ?? '',
            config.operation ?? existing?.operation ?? '',
            config.fieldsJson ?? existing?.fieldsJson ?? '[]',
            config.mediaInputsJson ?? existing?.mediaInputsJson ?? '{}',
            config.miniCardsJson ?? existing?.miniCardsJson ?? '{}',
            config.runningHubProfileId ?? existing?.runningHubProfileId ?? '',
            config.runTarget ?? existing?.runTarget ?? 'local',
            config.outputNodesJson ?? existing?.outputNodesJson ?? '',
            config.previewNodeId ?? existing?.previewNodeId ?? '',
            config.durationTargetJson ?? existing?.durationTargetJson ?? '',
            now,
        );
    }

    deleteWorkflowConfig(name: string): number {
        return Number(this.db.prepare("DELETE FROM workflow_configs WHERE name = ?").run(name).changes);
    }

    /**
     * 同一个云端档案对应的本地工作流（用户可能上传后又在本地断续编辑），按最近修改排序。
     * 「从 RunningHub 导入本地副本」用它把本地自定义的字段配置继承回来。
     */
    listWorkflowNamesByRunningHubProfile(profileId: string): string[] {
        if (!profileId) return [];
        const rows = this.db.prepare(
            "SELECT name FROM workflow_configs WHERE runninghub_profile_id = ? ORDER BY updated_at DESC",
        ).all(profileId) as Array<{ name: string }>;
        return rows.map((row) => String(row.name));
    }

    listAssets(options: { kind?: string; folderId?: string; dramaId?: string } = {}): Asset[] {
        const clauses: string[] = [];
        const values: Array<string | null> = [];
        if (options.kind && options.kind !== "all") { clauses.push("kind = ?"); values.push(options.kind); }
        if (options.folderId) { clauses.push("folder_id = ?"); values.push(options.folderId); }
        if (options.dramaId) { clauses.push("drama_id = ?"); values.push(options.dramaId); }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.db.prepare(`SELECT * FROM assets ${where} ORDER BY updated_at DESC`).all(...values) as Array<Record<string, unknown>>;
        const assets = rows.map(row => projectAsset(this, assetFromRow(row)));
        const canonicalIds = canonicalSharedAssetIds(this, assets);
        return assets.filter(asset => canonicalIds.has(asset.id));
    }

    getAsset(id: string): Asset | null {
        const asset = this.getAssetRecord(id);
        return asset ? projectAsset(this, asset) : null;
    }

    getAssetRecord(id: string): Asset | null {
        const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as Record<string, unknown> | undefined;
        return row ? assetFromRow(row) : null;
    }

    listSharedAssetRecordsForProject(projectId: string): Asset[] {
        return (this.db.prepare("SELECT * FROM assets WHERE json_extract(metadata_json, '$.sharedAssetSource.sourceProjectId')=?").all(projectId) as Record<string, unknown>[]).map(assetFromRow);
    }

    listAssetRecords(): Asset[] { return (this.db.prepare("SELECT * FROM assets ORDER BY updated_at DESC").all() as Record<string, unknown>[]).map(assetFromRow); }

    upsertAsset(asset: Asset, command?: AssetWriteCommand): Asset { return writeDramaAsset(this, asset, command); }

    upsertAssetRecord(asset: Asset) {
        const now = new Date().toISOString();
        const updatedAt = asset.updatedAt || now;
        const dramaId = asset.dramaId && this.db.prepare("SELECT 1 FROM drama_projects WHERE folder_id = ?").get(asset.dramaId) ? asset.dramaId : null;
        this.db.prepare(`
            INSERT INTO assets (id, kind, title, cover_url, tags_json, folder_id, drama_id, data_json, note, source, metadata_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind, title = excluded.title, cover_url = excluded.cover_url,
                tags_json = excluded.tags_json, folder_id = excluded.folder_id, drama_id = excluded.drama_id,
                data_json = excluded.data_json, note = excluded.note, source = excluded.source,
                metadata_json = excluded.metadata_json, updated_at = excluded.updated_at
        `        ).run(
            asset.id, asset.kind, asset.title ?? "",
            asset.coverUrl ?? "", JSON.stringify(asset.tags ?? []),
            asset.folderId ?? null, dramaId, JSON.stringify(asset.data ?? {}),
            asset.note ?? null, asset.source ?? null,
            JSON.stringify(asset.metadata ?? {}),
            asset.createdAt ?? now, updatedAt,
        );
        return this.getAssetRecord(asset.id)!;
    }

    replaceAssets(assets: Asset[], folders: AssetFolder[]) {
        const commits: CanvasCommit[] = [];
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const incoming = new Set(assets.map(a => a.id));
            // No deletion bypass for referenced shared assets through a full-list import.
            for (const current of this.listAssetRecords()) if (!incoming.has(current.id)) {
                if (current.metadata.sharedAssetSource) throw new Error("共享资产不能通过整库替换删除，请使用单项删除入口");
                this.deleteAssetRecord(current.id);
            }
            this.db.prepare("DELETE FROM asset_folders").run();
            for (const folder of folders) this.upsertAssetFolder(folder);
            for (const asset of assets) this.upsertAsset(asset, { withinTransaction: true, deferredCommits: commits });
            this.db.exec("COMMIT");
        } catch (error) { this.db.exec("ROLLBACK"); throw error; }
        for (const commit of commits) this.notifyCanvasCommit(commit);
    }

    deleteAsset(id: string): number { return deleteDramaAsset(this, id); }

    deleteAssetRecord(id: string): number {
        return Number(this.db.prepare("DELETE FROM assets WHERE id = ?").run(id).changes);
    }

    // ── asset_folders ─────────────────────────────────────────────────────

    listAssetFolders(): AssetFolder[] {
        const rows = this.db.prepare("SELECT * FROM asset_folders ORDER BY created_at ASC").all() as Array<Record<string, unknown>>;
        return rows.map((row) => ({
            id: String(row.id), name: String(row.name),
            parentId: row.parent_id ? String(row.parent_id) : null,
            createdAt: String(row.created_at),
        }));
    }

    upsertAssetFolder(folder: AssetFolder) {
        this.db.prepare(
            "INSERT INTO asset_folders (id, name, parent_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id"
        ).run(folder.id, folder.name, folder.parentId, folder.createdAt);
    }

    /** Folder removal is a scoped directory edit, never a full asset rewrite. */
    deleteAssetFolderWithContents(id: string) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const folders = this.listAssetFolders();
            const removed = new Set(folders.filter(folder => folder.id === id || folder.parentId === id).map(folder => folder.id));
            const movedAssetIds: string[] = [];
            let deleted = 0;
            for (const folder of removed) this.db.prepare("UPDATE asset_folders SET parent_id = NULL WHERE parent_id = ?").run(folder);
            for (const folder of removed) {
                const rows = this.db.prepare("SELECT id FROM assets WHERE folder_id = ?").all(folder) as {id:string}[];
                movedAssetIds.push(...rows.map(row=>row.id));
                this.db.prepare("UPDATE assets SET folder_id = NULL, updated_at = ? WHERE folder_id = ?").run(new Date().toISOString(),folder);
                deleted += this.deleteAssetFolder(folder);
            }
            this.db.exec("COMMIT");
            return {deleted, movedAssetIds, folders:this.listAssetFolders()};
        } catch (error) {this.db.exec("ROLLBACK");throw error;}
    }

    deleteAssetFolder(id: string): number {
        return Number(this.db.prepare("DELETE FROM asset_folders WHERE id = ?").run(id).changes);
    }

    // ── media_files ───────────────────────────────────────────────────────

    upsertMediaFile(...args: Parameters<SqliteMediaCatalog["upsertMediaFile"]>) { return this.mediaCatalog.upsertMediaFile(...args); }
    getMediaFile(...args: Parameters<SqliteMediaCatalog["getMediaFile"]>) { return this.mediaCatalog.getMediaFile(...args); }
    getMediaFileByDigest(...args: Parameters<SqliteMediaCatalog["getMediaFileByDigest"]>) { return this.mediaCatalog.getMediaFileByDigest(...args); }
    countMediaFileSharers(...args: Parameters<SqliteMediaCatalog["countMediaFileSharers"]>) { return this.mediaCatalog.countMediaFileSharers(...args); }
    listMediaFiles(...args: Parameters<SqliteMediaCatalog["listMediaFiles"]>) { return this.mediaCatalog.listMediaFiles(...args); }
    rebaseMediaFiles(...args: Parameters<SqliteMediaCatalog["rebaseMediaFiles"]>) { return this.mediaCatalog.rebaseMediaFiles(...args); }
    deleteMediaFile(...args: Parameters<SqliteMediaCatalog["deleteMediaFile"]>) { return this.mediaCatalog.deleteMediaFile(...args); }

    createGenerationLog(...args: Parameters<SqliteGenerationHistory["createGenerationLog"]>) { return this.generationHistory.createGenerationLog(...args); }
    updateGenerationLog(...args: Parameters<SqliteGenerationHistory["updateGenerationLog"]>) { return this.generationHistory.updateGenerationLog(...args); }
    reconcileStaleGenerationLogs(...args: Parameters<SqliteGenerationHistory["reconcileStaleGenerationLogs"]>) { return this.generationHistory.reconcileStaleGenerationLogs(...args); }
    getGenerationLog(...args: Parameters<SqliteGenerationHistory["getGenerationLog"]>) { return this.generationHistory.getGenerationLog(...args); }
    listGenerationLogs(...args: Parameters<SqliteGenerationHistory["listGenerationLogs"]>) { return this.generationHistory.listGenerationLogs(...args); }
    deleteGenerationLogs(...args: Parameters<SqliteGenerationHistory["deleteGenerationLogs"]>) { return this.generationHistory.deleteGenerationLogs(...args); }
    getH3NodeMaterials(...args: Parameters<SqliteGenerationHistory["getH3NodeMaterials"]>) { return this.generationHistory.getH3NodeMaterials(...args); }

    createMcpObservabilityEvent(...args: Parameters<SqliteMcpObservability["createMcpObservabilityEvent"]>) { return this.mcpObservability.createMcpObservabilityEvent(...args); }
    listMcpObservabilityEvents(...args: Parameters<SqliteMcpObservability["listMcpObservabilityEvents"]>) { return this.mcpObservability.listMcpObservabilityEvents(...args); }
    listMcpOptimizationMarkers(...args: Parameters<SqliteMcpObservability["listMcpOptimizationMarkers"]>) { return this.mcpObservability.listMcpOptimizationMarkers(...args); }
    saveMcpOptimizationMarker(...args: Parameters<SqliteMcpObservability["saveMcpOptimizationMarker"]>) { return this.mcpObservability.saveMcpOptimizationMarker(...args); }
    deleteMcpOptimizationMarker(...args: Parameters<SqliteMcpObservability["deleteMcpOptimizationMarker"]>) { return this.mcpObservability.deleteMcpOptimizationMarker(...args); }
    getMcpObservabilityReport(...args: Parameters<SqliteMcpObservability["getMcpObservabilityReport"]>) { return this.mcpObservability.getMcpObservabilityReport(...args); }

    // ── task history tombstones ───────────────────────────────────────────

    /** 查询已清理任务 ID 的凭据；不存在返回 null。 */
    getTaskTombstone(taskId: string): { taskId: string; kind: string; terminalStatus: string; createdAt: string; terminalAt: string; prunedAt: string; policyVersion: number } | null {
        const row = this.db.prepare(
            "SELECT task_id, kind, terminal_status, created_at, terminal_at, pruned_at, policy_version FROM task_history_tombstones WHERE task_id = ?"
        ).get(taskId) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
            taskId: String(row.task_id),
            kind: String(row.kind),
            terminalStatus: String(row.terminal_status),
            createdAt: String(row.created_at),
            terminalAt: String(row.terminal_at),
            prunedAt: String(row.pruned_at),
            policyVersion: Number(row.policy_version),
        };
    }

    /**
     * 记录已清理任务 ID 的凭据（幂等）。在任务族删除事务内、删除任务之前调用。
     * 凭据永久保留：不关联 tasks FK、不按 TTL 删除。
     */
    recordTaskTombstone(taskId: string, kind: string, terminalStatus: string, createdAt: string, terminalAt: string, policyVersion: number): void {
        this.db.prepare(
            "INSERT INTO task_history_tombstones (task_id, kind, terminal_status, created_at, terminal_at, pruned_at, policy_version) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(task_id) DO UPDATE SET terminal_status = excluded.terminal_status, pruned_at = excluded.pruned_at, policy_version = excluded.policy_version"
        ).run(taskId, kind, terminalStatus, createdAt, terminalAt, new Date().toISOString(), policyVersion);
    }

    /** New folder attempt reservation precedes the portable history write.
     * Only a matching row in the original database can establish non-admission. */
    folderAdmission(taskId: string) {
        const row = this.db.prepare("SELECT scope,attempt_id,input_hash,state,closed_at FROM folder_execution_admissions WHERE task_id=?").get(taskId);
        return row ? {scope:String(row.scope),attemptId:String(row.attempt_id),inputHash:String(row.input_hash),
            state:String(row.state) as "reserved"|"admitted"|"closed",closedAt:row.closed_at?String(row.closed_at):null} : null;
    }

    reserveFolderAdmission(taskId: string, scope: string, attemptId: string, inputHash: string) {
        // Atomic INSERT...SELECT, and never reserve a previously admitted/pruned ID.
        this.db.prepare(`INSERT INTO folder_execution_admissions(task_id,scope,attempt_id,input_hash,state,created_at)
            SELECT ?,?,?,?,'reserved',?
            WHERE NOT EXISTS(SELECT 1 FROM tasks WHERE id=?)
              AND NOT EXISTS(SELECT 1 FROM task_history_tombstones WHERE task_id=?)
            ON CONFLICT(task_id) DO NOTHING`).run(taskId,scope,attemptId,inputHash,new Date().toISOString(),taskId,taskId);
        const row=this.folderAdmission(taskId);
        if(!row||row.scope!==scope||row.attemptId!==attemptId||row.inputHash!==inputHash||row.state!=="reserved")
            throw Error("Folder task admission is already used, closed or not provable: "+taskId);
        return row;
    }

    closeFolderAdmission(taskId: string, scope: string, attemptId: string, inputHash: string) {
        // The same SQLite writer lock serializes this UPDATE with the task
        // INSERT trigger. A task ever admitted retains its state after pruning.
        this.db.prepare(`UPDATE folder_execution_admissions SET state='closed',closed_at=?
            WHERE task_id=? AND scope=? AND attempt_id=? AND input_hash=? AND state='reserved'
              AND NOT EXISTS(SELECT 1 FROM tasks WHERE id=?)
              AND NOT EXISTS(SELECT 1 FROM task_history_tombstones WHERE task_id=?)`)
            .run(new Date().toISOString(),taskId,scope,attemptId,inputHash,taskId,taskId);
        const row=this.folderAdmission(taskId);
        if(row?.state!=="closed"||row.scope!==scope||row.attemptId!==attemptId||row.inputHash!==inputHash)
            throw Error("Original executor cannot prove non-admission; reconcile the original receipt");
        return row;
    }

    /** Background capture is an immutable, original-root local write intent,
     * independent of runtime task admission and generation. */
    folderCaptureIntent(taskId:string) {
        const row=this.db.prepare("SELECT * FROM folder_capture_intents WHERE task_id=?").get(taskId);
        return row?{taskId:String(row.task_id),root:String(row.root),projectId:String(row.project_id),episodeId:String(row.episode_id),clipId:String(row.clip_id),
            attemptId:String(row.attempt_id),scope:String(row.scope),inputHash:String(row.input_hash),selectionVersion:row.selection_version?String(row.selection_version):undefined,
            state:String(row.state) as "pending"|"blocked"|"captured"|"selected"|"selection-skipped"|"terminal",reason:row.reason?String(row.reason):undefined}:null;
    }
    reserveFolderCaptureIntent(input:{taskId:string;root:string;projectId:string;episodeId:string;clipId:string;attemptId:string;scope:string;inputHash:string;selectionVersion?:string}) {
        this.db.prepare(`INSERT INTO folder_capture_intents(task_id,root,project_id,episode_id,clip_id,attempt_id,scope,input_hash,selection_version,state,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,'pending',?) ON CONFLICT(task_id) DO NOTHING`).run(input.taskId,input.root,input.projectId,input.episodeId,input.clipId,input.attemptId,input.scope,input.inputHash,input.selectionVersion??null,new Date().toISOString());
        const row=this.folderCaptureIntent(input.taskId);
        if(!row||(["taskId","root","projectId","episodeId","clipId","attemptId","scope","inputHash","selectionVersion"] as const).some(key=>row[key]!==input[key]))throw Error("Folder capture intent already has different identity or selection policy");
        return row;
    }
    /** A compact queue projection; filter by exact original scope before joins. */
    listFolderCaptureIntents(scope:string) {
        return this.db.prepare(`SELECT c.task_id,c.root,c.project_id,c.episode_id,c.clip_id,c.attempt_id,c.input_hash,c.state,c.reason,
            a.scope admission_scope,a.attempt_id admission_attempt_id,a.input_hash admission_input_hash,a.state admission_state,a.created_at admission_created_at,
            t.kind task_kind,t.status task_status,t.model,t.progress,t.error,t.updated_at task_updated_at,h.terminal_status pruned_status
            FROM folder_capture_intents c
            LEFT JOIN folder_execution_admissions a ON a.task_id=c.task_id
            LEFT JOIN tasks t ON t.id=c.task_id LEFT JOIN task_history_tombstones h ON h.task_id=c.task_id
            WHERE c.scope=? ORDER BY c.updated_at DESC,c.task_id`).all(scope).map(row=>({
                taskId:String(row.task_id),root:String(row.root),projectId:String(row.project_id),episodeId:String(row.episode_id),clipId:String(row.clip_id),attemptId:String(row.attempt_id),inputHash:String(row.input_hash),
                state:String(row.state),reason:row.reason?String(row.reason):undefined,admissionScope:row.admission_scope,admissionAttemptId:row.admission_attempt_id,admissionInputHash:row.admission_input_hash,admissionState:row.admission_state,
                taskKind:row.task_kind,taskStatus:row.task_status?String(row.task_status):undefined,model:row.model?String(row.model):undefined,progress:Number(row.progress??0),error:row.error?String(row.error):undefined,updatedAt:row.task_updated_at?String(row.task_updated_at):undefined,prunedStatus:row.pruned_status,createdAt:row.admission_created_at?String(row.admission_created_at):undefined
            }));
    }
    listPendingFolderBatchReportIds(afterId:string,limit:number) {
        // 驱动表必须是 folder_capture_intents（小表、游标走 PK）：先取候选窗口，再逐 id
        // 探 tasks。写成单条 JOIN 时 SQLite 会选 tasks 全表扫（id>'' 覆盖全部行），对每个
        // task 解压 input_json 后才探测空意图表——每 3 秒白烧数秒主线程，事件循环被占满，
        // 前端查询全部排队（制作台一直「查询中」）。
        const candidates = this.db.prepare(`SELECT task_id id, state FROM folder_capture_intents
            WHERE state<>'pending' AND task_id>? ORDER BY task_id LIMIT ?`).all(afterId,limit) as Array<{id:string;state:string}>;
        if(!candidates.length)return {ids:[] as string[],cursor:""};
        const probe = this.db.prepare(`SELECT c.task_id id FROM folder_capture_intents c
            JOIN tasks t ON t.id=c.task_id WHERE c.task_id=? AND t.status IN ('succeeded','failed','cancelled')
            AND json_extract(stored_json_text(t.input_json),'$.folderBatchJournal.binding.id') IS NOT NULL
            AND (coalesce(json_extract(stored_json_text(t.params_json),'$.folderBatchReportedCaptureState'),'')<>?
                OR coalesce(json_extract(stored_json_text(t.params_json),'$.folderBatchReportedTaskStatus'),'')<>t.status)`);
        const ids:string[]=[];
        for(const candidate of candidates){
            const row=probe.get(candidate.id,candidate.state) as {id?:string}|undefined;
            if(row?.id)ids.push(String(row.id));
        }
        return {ids,cursor:candidates.length===limit?candidates.at(-1)!.id:""};
    }
    listFolderCapturePending(limit:number) {
        return this.db.prepare(`SELECT c.task_id id FROM folder_capture_intents c
            JOIN tasks t ON t.id=c.task_id
            WHERE (c.state='pending' AND t.status IN ('succeeded','failed','cancelled'))
                OR (c.state='blocked' AND t.status='succeeded')
            ORDER BY c.updated_at,c.task_id LIMIT ?`).all(limit).map(row=>String(row.id));
    }
    settleFolderCaptureIntent(taskId:string,state:"blocked"|"captured"|"selected"|"selection-skipped"|"terminal",reason?:string) {
        // A retry cannot change a settled selection decision.
        this.db.prepare(`UPDATE folder_capture_intents SET state=?,reason=?,updated_at=? WHERE task_id=? AND state IN ('pending','blocked')`)
            .run(state,reason??null,new Date().toISOString(),taskId);
    }

    /** Reviewed production intent is durable local scheduling state, not a
     * second execution queue. Each target's attempt ID is immutable. */
    createFolderProductionRun(input:{planId:string;root:string;scope:string;projectId:string;plan:unknown;targets:{attemptId:string;state:string;reason?:string}[]}) {
        this.db.exec("BEGIN IMMEDIATE");
        try{
            const existing=this.db.prepare("SELECT plan_json,root,scope,project_id FROM folder_production_runs WHERE plan_id=?").get(input.planId);
            if(existing){
                if(existing.plan_json!==JSON.stringify(input.plan)||existing.root!==input.root||existing.scope!==input.scope||existing.project_id!==input.projectId)throw Error("Reviewed production plan identity already used");
            }else{
                const active=this.db.prepare("SELECT plan_id FROM folder_production_runs WHERE scope=? AND state IN ('running','paused')").get(input.scope);
                if(active)throw Error("Original production run remains active or paused");
                const now=new Date().toISOString();
                this.db.prepare("INSERT INTO folder_production_runs VALUES(?,?,?,?,?,'running',?,?)").run(input.planId,input.root,input.scope,input.projectId,JSON.stringify(input.plan),now,now);
                for(let i=0;i<input.targets.length;i++){
                    const target=input.targets[i];
                    this.db.prepare("INSERT INTO folder_production_targets(plan_id,ordinal,state,attempt_id,reason) VALUES(?,?,?,?,?)").run(input.planId,i,target.state,target.attemptId,target.reason??null);
                }
            }
            this.db.exec("COMMIT");
        }catch(error){this.db.exec("ROLLBACK");throw error;}
    }
    folderProductionRun(planId:string){
        const row=this.db.prepare("SELECT * FROM folder_production_runs WHERE plan_id=?").get(planId);
        if(!row)return null;
        const targets=this.db.prepare("SELECT * FROM folder_production_targets WHERE plan_id=? ORDER BY ordinal").all(planId).map(r=>({
            ordinal:Number(r.ordinal),state:String(r.state),attemptId:String(r.attempt_id),taskId:r.task_id?String(r.task_id):undefined,expectedHash:r.expected_hash?String(r.expected_hash):undefined,reason:r.reason?String(r.reason):undefined}));
        return {planId:String(row.plan_id),root:String(row.root),scope:String(row.scope),projectId:String(row.project_id),state:String(row.state),createdAt:String(row.created_at),plan:JSON.parse(String(row.plan_json)) as unknown,targets};
    }
    listFolderProductionRuns(scope?:string){
        const rows=scope===undefined?this.db.prepare("SELECT plan_id FROM folder_production_runs r WHERE state IN ('running','paused') OR (state='cancelled' AND EXISTS(SELECT 1 FROM folder_production_targets t WHERE t.plan_id=r.plan_id AND t.state NOT IN ('completed','skipped','blocked','failed','cancelled'))) ORDER BY created_at,plan_id").all():
            this.db.prepare("SELECT plan_id FROM folder_production_runs WHERE scope=? ORDER BY created_at DESC,plan_id").all(scope);
        return rows.map(r=>String(r.plan_id));
    }
    controlFolderProductionRun(planId:string,action:"pause"|"resume"|"cancel"){
        const state=action==="pause"?"paused":action==="resume"?"running":"cancelled";
        this.db.exec("BEGIN IMMEDIATE");
        try{
            if(action==="resume"){
                const row=this.db.prepare("SELECT scope,state FROM folder_production_runs WHERE plan_id=?").get(planId);
                if(row?.state==="paused"&&this.db.prepare("SELECT plan_id FROM folder_production_runs WHERE scope=? AND plan_id<>? AND state IN ('running','paused')").get(String(row.scope),planId))throw Error("Another run is active");
            }
            this.db.prepare("UPDATE folder_production_runs SET state=?,updated_at=? WHERE plan_id=? AND state IN ('running','paused')").run(state,new Date().toISOString(),planId);
            if(action==="cancel")this.db.prepare("UPDATE folder_production_targets SET state='cancelled',reason='Remaining production cancelled' WHERE plan_id=? AND state IN ('pending','waiting-tailframe')").run(planId);
            this.db.exec("COMMIT");
        }catch(error){this.db.exec("ROLLBACK");throw error;}
    }
    updateFolderProductionTarget(planId:string,ordinal:number,expectedState:string,patch:{state:string;expectedHash?:string;taskId?:string;reason?:string},requireRunning=false){
        const result=this.db.prepare(`UPDATE folder_production_targets SET state=?,expected_hash=COALESCE(?,expected_hash),task_id=COALESCE(?,task_id),reason=?
            WHERE plan_id=? AND ordinal=? AND state=? AND (?=0 OR EXISTS(SELECT 1 FROM folder_production_runs WHERE plan_id=? AND state='running'))`)
            .run(patch.state,patch.expectedHash??null,patch.taskId??null,patch.reason??null,planId,ordinal,expectedState,requireRunning?1:0,planId);
        return Number(result.changes)===1;
    }
    finishFolderProductionRun(planId:string){
        this.db.prepare(`UPDATE folder_production_runs SET state='finished',updated_at=? WHERE plan_id=? AND state='running'
            AND NOT EXISTS(SELECT 1 FROM folder_production_targets WHERE plan_id=? AND state NOT IN ('completed','skipped','blocked','failed','cancelled'))`)
            .run(new Date().toISOString(),planId,planId);
    }
    // ── tasks ─────────────────────────────────────────────────────────────

    createTask(idOrKind: string, inputOrKindOrInput?: string | Record<string, unknown>, paramsOrInput?: Record<string, unknown>, paramsOrParams?: Record<string, unknown>): RuntimeTask {
        // 兼容两种调用：
        //   createTask(kind, input, params)
        //   createTask(id, kind, input, params) — 客户端预生成 taskId 用于「前端能跨刷新
        //   跨进程找回任务」，避免 onTaskId 回调还没写盘时用户刷新导致任务 ID 丢失。
        let id: string;
        let kind: string;
        let input: Record<string, unknown>;
        let params: Record<string, unknown>;
        if (paramsOrParams !== undefined) {
            id = idOrKind;
            kind = inputOrKindOrInput as string;
            input = (paramsOrInput as Record<string, unknown>) || {};
            params = paramsOrParams;
            if (!/^[A-Za-z0-9._:\-]{1,128}$/.test(id)) throw new Error(`Invalid clientTaskId: ${id}`);
        } else {
            kind = idOrKind;
            input = (inputOrKindOrInput as Record<string, unknown>) || {};
            params = paramsOrInput || {};
            id = crypto.randomUUID();
        }
        const now = new Date().toISOString();
        const taskFields = taskSearchFields(kind, input, params);
        const studioTarget = this.studioPromptTarget(kind, input);
        if (studioTarget) this.requireStudioPromptTarget(taskFields.projectId, taskFields.segmentId, studioTarget);
        try {
            const fields = taskFields;
            this.db.prepare(
                "INSERT INTO tasks (id, kind, status, progress, input_json, params_json, created_at, updated_at, project_id, node_id, segment_id, model, is_image, is_video) VALUES (?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ).run(id, kind, encodeStoredJson(input), encodeStoredJson(params), now, now, fields.projectId, fields.nodeId, fields.segmentId, fields.model, fields.isImage, fields.isVideo);
        } catch (error) {
            // 客户端传来的 id 已存在（重试 / 多标签）→ 直接复用该任务，让新请求接上同一行记录。
            const existing = this.getTask(id);
            if (existing) return existing;
            // id 不在 tasks 但存在于 tombstone → 该 ID 已被容量清理删除，
            // 不能当作不存在而新建同 ID（会重新执行/收费）。返回明确的历史不可用语义。
            const tombstone = this.getTaskTombstone(id);
            if (tombstone) {
                const err = new Error(`TASK_HISTORY_PRUNED: ${id}`);
                (err as unknown as { code: string; retryable: boolean }).code = "TASK_HISTORY_PRUNED";
                (err as unknown as { retryable: boolean }).retryable = false;
                throw err;
            }
            throw error;
        }
        if (kind !== "canvas-browser-script" || input.mode === "text") this.syncSegmentPromptStateOnCreate(id, kind, taskFields);
        return this.getTask(id)!;
    }

    /** 阶段2裁决（a）+统一作业行：canvas-text 段撰写任务创建时同事务补 segment_prompt 作业行并把段置 queued（修订号+1）。直写链与流水线链共用此漏斗，记录行即作业行（attempt=0 展示行），不再双计。 */
    private syncSegmentPromptStateOnCreate(taskId: string, kind: string, fields: { projectId: string | null; segmentId: string | null }) {
        if (kind !== "canvas-text" && kind !== "canvas-browser-script") return;
        if (!fields.projectId || !fields.segmentId) return;
        // 已在外层事务（如测试直插）时仍走同连接语句，天然同事务；无外层事务时本函数不自开事务（createTask 为单语句插入，随后作业行紧跟，崩溃窗口仅中间态可由下次读取派生兜底）。
        try { this.markSegmentPromptRequestedInternal(fields.projectId, fields.segmentId, taskId); } catch { /* 状态表未建（<54 库）不阻断任务创建 */ }
    }
    private markSegmentPromptRequestedInternal(projectId: string, segmentId: string, taskId: string | null) {
        const ep = this.getDramaEpisodeByCanvasId(projectId);
        if (!ep) return;
        const existing = this.db.prepare("SELECT prompt_revision FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?").get(ep.id, segmentId) as { prompt_revision: number } | undefined;
        if (!existing) {
            const now = new Date().toISOString();
            this.db.prepare("INSERT INTO episode_segment_prompt_states (episode_id, segment_id, prompt_status, prompt_error, prompt_revision, input_hash, task_id, updated_at) VALUES (?,?,?,?,1,'',?,?)").run(ep.id, segmentId, "queued", null, taskId, now);
        } else {
            markSegmentPromptRequested(this.db, ep.id, segmentId, taskId);
        }
        this.ensureSegmentPromptJobRow(ep, segmentId, taskId);
    }
    /** 统一作业行（直写链）：与流水线扇出/段级派发同键（drama:episode:segment_prompt:index），
     *  这样底部队列的 segmentQueue 按 index 查真行、status 的 segment_ 过滤与 jobCounts 同源计数才认得；
     *  payload 同形状（episodeId/episodeNumber/segmentIndex/segmentId + 直写标记），供 jobAllowed/render/
     *  等待汇总按 payload 查同段行。该行由前端直写链的 canvas-text 任务真实驱动（非调度派发），
     *  终态由 syncSegmentPromptStateOnUpdate 同步，调度领取侧按直写标记跳过避免重复执行。 */
    ensureSegmentPromptJobRow(ep: { id: string; dramaId?: string | number | null; episodeNumber?: number }, segmentId: string, taskId: string | null) {
        const dramaId = ep.dramaId ? String(ep.dramaId) : "";
        if (!dramaId) return;
        const existing = this.db.prepare("SELECT id, payload_json FROM drama_pipeline_jobs WHERE episode_id=? AND kind='segment_prompt' AND json_extract(payload_json, '$.segmentId')=? ORDER BY created_at DESC LIMIT 1").get(ep.id, segmentId) as { id: string; payload_json?: string } | undefined;
        const now = new Date().toISOString();
        if (!existing) {
            const index = this.nextSegmentPromptIndex(ep.id);
            const key = `${dramaId}:${ep.id}:segment_prompt:${index}`;
            this.db.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id) VALUES(?,?,?,?,?,'queued',0,0,?,?,?, '[]',?,?,?)")
                .run(key, dramaId, ep.id, "segment_prompt", "segment_prompt", key, this.segmentPromptJobLabel(ep, index), JSON.stringify({ episodeId: ep.id, episodeNumber: Number(ep.episodeNumber || 0), segmentIndex: index, segmentId, directWrite: true }), now, now, taskId);
        } else if (taskId) {
            // 复用同段既有行（扇出或先前直写）：只回填任务并置 queued，payload 原样保留——
            // segmentQueue 已按 payload.segmentId 命中本段行（见 pipeline.segmentQueue），
            // 不再要求行落在当前生产 index 键上；强行改键会与扇出行主键冲突并吞掉历史。
            // 补 directWrite 标记：扇出行被直写复用后须退出调度领取，避免调度与直写双跑；
            // 仅当 payload 无此标记时重写一次（同形状合并，不动其余字段）。
            let payload: Record<string, unknown> | null = null;
            try { payload = JSON.parse(String(existing.payload_json || "{}")) as Record<string, unknown>; } catch { payload = null; }
            if (payload && payload.directWrite !== true) {
                payload.directWrite = true;
                this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', error=NULL, task_id=?, payload_json=?, updated_at=? WHERE id=?")
                    .run(taskId, JSON.stringify(payload), now, existing.id);
            } else {
                this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', error=NULL, task_id=?, updated_at=? WHERE id=?").run(taskId, now, existing.id);
            }
        }
    }
    /** 该集尚无同段行时分配未占用的 segmentIndex（避开扇出已建的 0..n，保证直写行与扇出行键互不冲突）。 */
    private nextSegmentPromptIndex(episodeId: string): number {
        const rows = this.db.prepare("SELECT payload_json FROM drama_pipeline_jobs WHERE episode_id=? AND kind='segment_prompt'").all(episodeId) as Array<{ payload_json: string }>;
        const used = new Set<number>();
        for (const row of rows) {
            try { const p = JSON.parse(String(row.payload_json || "{}")); const n = Number(p?.segmentIndex); if (Number.isInteger(n) && n >= 0) used.add(n); } catch { /* 坏 payload 不占号 */ }
        }
        let index = 0;
        while (used.has(index)) index += 1;
        return index;
    }
    private segmentPromptJobLabel(ep: { episodeNumber?: number }, index: number): string {
        const no = Number(ep.episodeNumber || 0);
        return `第${no || "?"}集 · 段 ${index + 1} · 视频提示词`;
    }
    /** 直写链任务同步时按 task_id 定位统一作业行（新旧任务共用一行，取最新绑定）。 */
    private syncSegmentPromptJobRow(taskId: string, status: string, error: string | null) {
        try {
            const row = this.db.prepare("SELECT id, payload_json FROM drama_pipeline_jobs WHERE task_id=? AND kind='segment_prompt' ORDER BY updated_at DESC LIMIT 1").get(taskId) as { id: string; payload_json: string } | undefined;
            if (!row) return;
            const st = status.toLowerCase();
            const now = new Date().toISOString();
            if (st === "running") this.db.prepare("UPDATE drama_pipeline_jobs SET status='running', started_at=COALESCE(started_at, ?), updated_at=? WHERE id=?").run(now, now, row.id);
            else if (st === "awaiting_confirmation") this.db.prepare("UPDATE drama_pipeline_jobs SET status='queued', updated_at=? WHERE id=?").run(now, row.id);
            else if (st === "succeeded" || st === "success") this.db.prepare("UPDATE drama_pipeline_jobs SET status='succeeded', error=NULL, finished_at=?, updated_at=? WHERE id=?").run(now, now, row.id);
            else if (st === "failed" || st === "cancelled" || st === "error") this.db.prepare("UPDATE drama_pipeline_jobs SET status='failed', error=?, finished_at=?, updated_at=? WHERE id=?").run(error || "撰写失败", now, now, row.id);
        } catch { /* 作业行表缺失不阻断任务终态写入 */ }
    }
    private studioPromptTarget(kind: string, input: Record<string, unknown>) {
        if (kind !== "canvas-text" && !(kind === "canvas-browser-script" && input.mode === "text")) return;
        const marker = recordOf(input.params).studioPromptTarget;
        if (marker === undefined) return;
        const { nodeId, clipId, sourceHash } = recordOf(marker);
        if (input.nodeId || typeof nodeId !== "string" || !nodeId || typeof clipId !== "string" || !clipId || typeof sourceHash !== "string") {
            throw collaborationError("PROMPT_WRITE_STALE", "提示词撰写缺少有效的 H3 段目标");
        }
        return { nodeId, clipId, sourceHash };
    }

    private requireStudioPromptTarget(projectId: string | null | undefined, segmentId: string | null | undefined,
        target: { nodeId: string; clipId: string; sourceHash: string }) {
        const ep = projectId && this.getDramaEpisodeByCanvasId(projectId);
        const project = ep && this.getCanvasProject(projectId!);
        const live = project && segmentId && segmentExecutionTargets(project.nodes, { kind: "episode", id: ep!.id }).get(segmentId);
        if (!live || live.nodeId !== target.nodeId || live.segmentId !== target.clipId) {
            throw collaborationError("PROMPT_WRITE_STALE", "本段没有唯一可写入的 H3 Clip，请在制作台同步分镜到画布");
        }
        const draft = this.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(ep!.id);
        const director = recordOf(recordOf(parseJsonObject(draft?.draft_json)).director);
        const segments = recordOf(director.source).segments;
        if (String(director.sourceHash || "") !== target.sourceHash ||
            (Array.isArray(segments) && !segments.some(segment => String(recordOf(segment).id) === segmentId))) {
            throw collaborationError("PROMPT_WRITE_STALE", "本段制作稿已变化，请刷新制作台");
        }
        return { project: project as CanvasProject, source: recordOf(director.source) };
    }

    /** A Studio provider result is written through ordinary canvas ops. The task
     * status remains the provider's result; the writeback receipt reports storage. */
    private finishStudioPrompt(task: RuntimeTask) {
        const target = this.studioPromptTarget(task.kind, task.input);
        if (!target) return;
        let writeback: Record<string, unknown>;
        try {
            let prompt = segmentPromptTaskText(task.result);
            const check = validateH3SixSectionPrompt(prompt);
            if (!prompt || !check.ok) throw new Error(uncommittedSegmentPromptError(task.result));
            const { project, source } = this.requireStudioPromptTarget(task.projectId, task.segmentId, target);
            prompt = renderWriterClipSchedule(source, task.segmentId!, prompt);
            const operationId = `studio-segment-prompt:${task.id}`;
            const commit = this.applyCanvasProjectOperations(project.id, undefined, [{
                type: "update_h3_segment", nodeId: target.nodeId, segmentId: target.clipId,
                promptWriteTaskId: task.id,
                patch: { prompt, promptCustom: false, ...(target.sourceHash ? { promptSourceHash: target.sourceHash } : {}) },
            }], { operationId, source: { clientId: `task:${task.id}`, kind: "system", label: "制作台提示词" } }, "delta");
            if (!commit.operationResults.some(result => result.updatedSegmentIds?.includes(target.clipId))) {
                throw new Error("后端没有确认本段提示词已写入");
            }
            writeback = { ok: true, operationId: commit.operationId, revision: commit.revision };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            writeback = { ok: false, error: message };
            const ep = task.projectId && this.getDramaEpisodeByCanvasId(task.projectId);
            if (ep && task.segmentId) {
                const changed = this.db.prepare("UPDATE episode_segment_prompt_states SET prompt_status='failed', prompt_error=?, updated_at=? WHERE episode_id=? AND segment_id=? AND task_id=? AND prompt_status IN ('queued','running')")
                    .run(message, new Date().toISOString(), ep.id, task.segmentId, task.id);
                if (changed.changes) this.syncSegmentPromptJobRow(task.id, "failed", message);
            }
        }
        this.db.prepare("UPDATE tasks SET result_json=? WHERE id=?")
            .run(JSON.stringify({ ...task.result, studioPromptWriteback: writeback }), task.id);
    }

    /** Only the current attempt may update prompt/queue state, and a terminal
     * text task is never a durable Clip write. The status change below reports
     * the actual missing output or the pending canvas commit after a reload. */
    private syncSegmentPromptStateOnUpdate(task: RuntimeTask) {
        if (task.kind !== "canvas-text" && !(task.kind === "canvas-browser-script" && task.input.mode === "text")) return;
        if (!task.projectId || !task.segmentId) return;
        const ep = this.getDramaEpisodeByCanvasId(task.projectId);
        if (!ep) return;
        const now = new Date().toISOString();
        if (task.status === "running" || task.status === "awaiting_confirmation") {
            const next = task.status === "running" ? "running" : "queued";
            const changed = this.db.prepare("UPDATE episode_segment_prompt_states SET prompt_status=?, updated_at=? WHERE episode_id=? AND segment_id=? AND task_id=? AND prompt_status IN ('queued','running')")
                .run(next, now, ep.id, task.segmentId, task.id);
            if (changed.changes) this.syncSegmentPromptJobRow(task.id, task.status, null);
        } else if (["succeeded", "failed", "cancelled"].includes(task.status)) {
            if (task.status === "succeeded" && this.studioPromptTarget(task.kind, task.input)) {
                this.finishStudioPrompt(task);
                return;
            }
            const error = task.status === "succeeded" ? uncommittedSegmentPromptError(task.result) : task.error || "撰写失败";
            const changed = this.db.prepare("UPDATE episode_segment_prompt_states SET prompt_status='failed', prompt_error=?, updated_at=? WHERE episode_id=? AND segment_id=? AND task_id=? AND prompt_status IN ('queued','running')")
                .run(error, now, ep.id, task.segmentId, task.id);
            if (changed.changes) this.syncSegmentPromptJobRow(task.id, "failed", error);
        }
    }

    private syncCommittedClipPrompts(projectId: string, previous: CanvasProject, project: CanvasProject, ops: CanvasOperation[]) {
        const writes = ops.filter(op => op.type === "update_h3_segment" && (op.promptWriteTaskId !== undefined
            || Object.hasOwn(recordOf(op.patch), "prompt") || (Array.isArray(op.patchDelete) && op.patchDelete.includes("prompt"))));
        if (!writes.length) return;
        const ep = this.getDramaEpisodeByCanvasId(projectId);
        if (!ep) {
            if (writes.some(op => op.promptWriteTaskId !== undefined)) throw collaborationError("PROMPT_WRITE_STALE", "提示词任务不属于当前分集画布");
            return;
        }
        const owner = { kind: "episode" as const, id: ep.id };
        const byLocation = new Map([...segmentExecutionTargets(project.nodes, owner).values()]
            .map(item => [JSON.stringify([item.nodeId, item.segmentId]), item]));
        const previousTargets = segmentExecutionTargets(previous.nodes, owner);
        const draftRow = this.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(ep.id);
        const director = recordOf(recordOf(parseJsonObject(draftRow?.draft_json)).director);
        const sourceIds = Array.isArray(recordOf(director.source).segments)
            ? new Set((recordOf(director.source).segments as Array<Record<string, unknown>>).map(segment => String(segment.id))) : null;
        for (const op of writes) {
            const target = byLocation.get(JSON.stringify([op.nodeId, op.segmentId]));
            const taskId = op.promptWriteTaskId;
            const patch = recordOf(op.patch);
            delete op.promptWriteTaskId; // Transaction-only proof; do not broadcast or replay it.
            if (!target || (sourceIds && !sourceIds.has(target.targetId))) {
                if (taskId !== undefined) throw collaborationError("PROMPT_WRITE_STALE", "提示词任务的 Clip 已不存在或不属于当前分集");
                continue;
            }
            const row = this.db.prepare("SELECT task_id, prompt_status, prompt_revision FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?")
                .get(ep.id, target.targetId) as { task_id: string | null; prompt_status: string; prompt_revision: number } | undefined;
            const text = String(target.clip.prompt || "");
            const check = validateH3SixSectionPrompt(text);
            const schedule = formalClipScheduleIssue(recordOf(director.source), target.targetId, text);
            if (schedule) throw collaborationError(schedule.code, schedule.message);
            let receiptTaskId: string | undefined;
            if (taskId !== undefined) {
                const task = typeof taskId === "string" && taskId === row?.task_id ? this.getTask(taskId) : null;
                if (!task || task.projectId !== projectId || task.segmentId !== target.targetId || task.status !== "succeeded"
                    || (task.kind !== "canvas-text" && !(task.kind === "canvas-browser-script" && task.input.mode === "text"))
                    || row?.prompt_status === "none" || row?.prompt_status === "stale"
                    || (director.sourceHash && director.sourceHash !== patch.promptSourceHash)) {
                    throw collaborationError("PROMPT_WRITE_STALE", "本段提示词任务或制作稿已更新，请重新读取本段后撰写或保存");
                }
                const studio = this.studioPromptTarget(task.kind, task.input);
                if (studio && (studio.nodeId !== target.nodeId || studio.clipId !== target.segmentId
                    || studio.sourceHash !== String(director.sourceHash || "") || renderWriterClipSchedule(recordOf(director.source), target.targetId, segmentPromptTaskText(task.result)) !== text)) {
                    throw collaborationError("PROMPT_WRITE_STALE", "已写出的提示词不再属于当前段或版本，请重新读取本段");
                }
                if (row?.prompt_status === "ready" && previousTargets.get(target.targetId)?.clip.prompt !== text) {
                    throw collaborationError("PROMPT_WRITE_STALE", "这次撰写任务已经写回；更改现稿请在编辑器中保存");
                }
                if (!Object.hasOwn(patch, "prompt") || patch.prompt !== text || !check.ok) {
                    throw collaborationError("PROMPT_INCOMPLETE_H3_SIX_SECTION", check.ok ? "缺少本轮实际写入的段正文" : check.error);
                }
                receiptTaskId = task.id;
            } else if (patch.promptCustom === false) {
                // Compatibility for existing clients: only exact output from
                // the current task can finish a write without its explicit ID.
                const task = row?.task_id ? this.getTask(row.task_id) : null;
                const output = Array.isArray(task?.result?.texts) ? task.result.texts.map(item => recordOf(item).content || "").join("\n") : "";
                // 显式采用编译正文（adoptCompiledPrompts）没有撰写任务：正文是编译器产物，
                // 清空的 promptSourceHash 是采用的签名；六段校验在下方统一执行。
                const adoptedCompilation = !task && patch.promptSourceHash === "" && check.ok;
                if (!adoptedCompilation
                    && (task?.status !== "succeeded" || !check.ok || cleanWrittenPrompt(output) !== text
                    || row?.prompt_status === "none" || row?.prompt_status === "stale"
                    || (row?.prompt_status === "ready" && previousTargets.get(target.targetId)?.clip.prompt !== text))) {
                    throw collaborationError("PROMPT_WRITE_STALE", "无法核对本轮提示词任务，请刷新制作台后重新保存");
                }
                receiptTaskId = task?.id;
            }
            // Only model-authored task writeback is checked here. Explicit manual
            // repairs keep their existing authority and old drafts their compatibility.
            const source = recordOf(director.source);
            if (receiptTaskId && recordOf(source.prompt_assembly).version === 2) {
                const segments = Array.isArray(source.segments) ? source.segments.map(recordOf) : [];
                const segment = segments.find(item => String(item.id) === target.targetId);
                const ids = Array.isArray(segment?.shot_ids) ? segment.shot_ids.map(String) : [];
                const allShots = Array.isArray(source.shots) ? source.shots.map(recordOf) : [];
                const ordered = ids.map(id => allShots.find(shot => String(shot.id) === id));
                if (ids.length && ordered.every(Boolean)) {
                    const speech = writerSpeechIssue(text, projectWriterDialogue(source, ordered as Record<string, unknown>[],
                        Number(source.fps_num || 24) / Number(source.fps_den || 1)));
                    if (speech) throw collaborationError("CLIP_DIALOGUE_MISMATCH", speech);
                }
            }
            if (!text.trim()) {
                this.db.prepare("UPDATE episode_segment_prompt_states SET prompt_status='none', prompt_error=NULL, task_id=NULL, updated_at=? WHERE episode_id=? AND segment_id=?")
                    .run(new Date().toISOString(), ep.id, target.targetId);
                if (row?.task_id) this.syncSegmentPromptJobRow(row.task_id, "failed", "画布没有本段提示词");
            } else if (check.ok || patch.promptCustom === true) {
                if (receiptTaskId) {
                    completeSegmentPromptWrite(this.db, ep.id, target.targetId, { expectedRevision: row!.prompt_revision, ok: true, taskId: receiptTaskId });
                    this.syncSegmentPromptJobRow(receiptTaskId, "succeeded", null);
                } else {
                    // Manual/canonical writes have their own authority. Do not
                    // link them to (or let them be revived by) an older task.
                    completeAuthorizedPromptWrite(this.db, ep.id, target.targetId);
                }
            }
        }
    }

    updateTask(id: string, patch: { status?: RuntimeTaskStatus; progress?: number; result?: Record<string, unknown> | null; error?: string | null; executor?: string; params?: Record<string, unknown> }): RuntimeTask {
        const current = this.getTask(id);
        if (!current) throw new Error(`Task not found: ${id}`);
        const nextParams: Record<string, unknown> = patch.params || patch.executor
            ? { ...current.params, ...(patch.params || {}), ...(patch.executor ? { executor: patch.executor } : {}) }
            : current.params;
        // 不依赖排队回调最终被唤醒；取消或终结即清除当前等待原因。
        if (patch.status && patch.status !== "queued" && patch.status !== "running" && nextParams.waitReason) nextParams.waitReason = "";
        const next = {
            ...current,
            ...patch,
            params: nextParams,
            updatedAt: new Date().toISOString(),
        };
        this.db.prepare(
            "UPDATE tasks SET status = ?, progress = ?, params_json = ?, result_json = ?, error = ?, updated_at = ? WHERE id = ?"
        ).run(
            next.status,
            Math.max(0, Math.min(1, next.progress)),
            encodeStoredJson(next.params),
            next.result == null ? null : JSON.stringify(next.result),
            next.error || null,
            next.updatedAt,
            id,
        );
        // 任务终态由多个入口写入（dispatcher、孤儿回收、运维清理）。在这里集中把仍挂在
        // running/queued 的生成日志收敛到同一终态，避免制作台队列一直显示假「运行中」。
        if (patch.status && next.status !== current.status) this.syncTerminalGenerationLogs(next);
        if (patch.status && next.status !== current.status) this.syncSegmentPromptStateOnUpdate(next);
        return this.getTask(id)!;
    }

    /** 任务进入终态时同步其关联且尚未终结的生成日志；已终结的日志不改写。 */
    private syncTerminalGenerationLogs(task: RuntimeTask): void {
        if (task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled") return;
        const rows = this.db.prepare(
            "SELECT id, started_at FROM generation_logs WHERE runtime_task_id=? AND status IN ('queued','running')"
        ).all(task.id) as Array<{ id: string; started_at: string | null }>;
        if (!rows.length) return;
        const status = task.status === "succeeded" ? "success" : task.status;
        const finishedAt = task.updatedAt || new Date().toISOString();
        const startedMs = rows.find(row => row.started_at)?.started_at || task.createdAt;
        const parsed = Date.parse(startedMs);
        const durationMs = Number.isFinite(parsed) ? Math.max(0, Date.parse(finishedAt) - parsed) : 0;
        const outputs = Array.isArray(task.outputs) && task.outputs.length ? task.outputs
            : Array.isArray(task.result?.media) ? task.result!.media as Array<Record<string, unknown>> : [];
        for (const row of rows) {
            this.updateGenerationLog(row.id, { status, finishedAt, durationMs, error: task.error || undefined, outputs });
        }
    }

    /** H3 决议与事件必须在同一个 SQLite 事务里落库；状态和版本共同构成 CAS。 */
    transitionH3Task(id: string, expectedStatus: RuntimeTaskStatus, expectedRevision: number, patch: { status: RuntimeTaskStatus; progress?: number; result: Record<string, unknown>; error?: string | null }, event: { type: string; payload: Record<string, unknown> }): RuntimeTask | null {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const current = this.getTask(id);
            const confirmation = current?.result?.confirmation;
            const revision = confirmation && typeof confirmation === "object" && !Array.isArray(confirmation)
                ? Number((confirmation as Record<string, unknown>).revision || 0) : 0;
            if (!current || current.kind !== "canvas-h3-run" || current.status !== expectedStatus || revision !== expectedRevision) {
                this.db.exec("ROLLBACK");
                return null;
            }
            const task = this.updateTask(id, patch);
            this.addTaskEvent(id, event.type, event.payload);
            this.addTaskEvent(id, `status:${patch.status}`, { taskId: id, status: patch.status });
            this.db.exec("COMMIT");
            return task;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    getTask(id: string): RuntimeTask | null {
        const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
        return row ? this.taskFromRow(row) : null;
    }

    /** Status polling must not load or decode task input, results or history. */
    getTaskStatus(id: string): Pick<RuntimeTask, "id" | "status"> | null {
        return (this.db.prepare("SELECT id, status FROM tasks WHERE id = ?").get(id) as
            Pick<RuntimeTask, "id" | "status"> | undefined) ?? null;
    }

    getTaskSequence(id: string): number | undefined {
        const row = this.db.prepare("SELECT rowid AS sequence FROM tasks WHERE id = ?").get(id) as { sequence?: number } | undefined;
        return row && Number.isSafeInteger(Number(row.sequence)) ? Number(row.sequence) : undefined;
    }

    /** Keyset cursor over just the stopped reviews; do not decode prompt/plan/history
     * or let a permanently unavailable old receipt starve a later one. */
    listPendingEngineBatchJournalIds(afterId: string, limit: number): string[] {
        return (this.db.prepare(`SELECT id FROM tasks t WHERE kind='canvas-h3-run'
            AND status IN ('succeeded','failed','cancelled') AND id>?
            AND json_extract(stored_json_text(params_json),'$.engineBatchJournalPending')=1 ORDER BY id LIMIT ?`).all(afterId,limit) as Array<{id:string}>).map(row=>row.id);
    }

    listParkedVideoReviewIds(afterId: string, limit: number): string[] {
        return (this.db.prepare(`SELECT id FROM tasks t WHERE status IN ('failed','cancelled') AND id>?
            AND (result_json IS NULL OR json_valid(result_json))
            AND NOT COALESCE(json_extract(result_json, '$.submissionReviewDisposition') IN ('archived_unverified','released_cancelled'),0)
            AND ((status='failed' AND kind='canvas-h3-run' AND json_type(result_json, '$.submissionReviewChildTaskId')='text')
              OR (kind='canvas-video' AND (json_extract(result_json, '$.engineSubmissionPending')=1
                  OR error LIKE '%ENGINE_VIDEO_STATUS_UNVERIFIED%'
                  OR (status='cancelled' AND EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.type IN ('engine_video_request','engine_submitted','submission_unknown')))))) ORDER BY id LIMIT ?`).all(afterId, limit) as Array<{ id: string }>).map(row => row.id);
    }

    /** 启动恢复只读取最新候选；已结束任务仅限仍被 H3 画布绑定或日志未收口。 */
    listStartupRecoveryTasks(boundH3ParentIds: string[], limit = 10): RuntimeTask[] {
        const rows = this.db.prepare(`
            SELECT t.* FROM tasks t
            WHERE t.status IN ('running', 'queued', 'awaiting_confirmation')
               OR (t.kind = 'canvas-h3-run'
                   AND t.status IN ('succeeded', 'failed', 'cancelled')
                   AND t.id IN (SELECT value FROM json_each(?)))
               OR (t.kind = 'canvas-video' AND t.status = 'failed'
                   AND json_valid(t.result_json)
                   AND json_extract(t.result_json, '$.engineSubmissionPending') = 1
                   AND COALESCE(CASE
                       WHEN typeof(t.params_json) = 'blob' THEN json_extract(stored_json_text(t.params_json), '$.canvasBinding.segmentId')
                       WHEN json_valid(t.params_json) THEN json_extract(t.params_json, '$.canvasBinding.segmentId')
                   END, '') = '')
               OR (t.kind IN ('comfyui:minimax-h3', 'runninghub:minimax-h3', 'runninghub:workflow')
                   AND t.status IN ('succeeded', 'failed', 'cancelled')
                   AND EXISTS (
                       SELECT 1 FROM generation_logs l
                       WHERE l.id = json_extract(stored_json_text(t.params_json), '$.canvasBinding.generationLogId')
                         AND l.runtime_task_id = t.id
                         AND l.status IN ('queued', 'running')
                   ))
            ORDER BY t.created_at DESC, t.id DESC
            LIMIT ?
        `).all(JSON.stringify(boundH3ParentIds), limit) as Array<Record<string, unknown>>;
        return rows.map((row) => this.taskFromRow(row));
    }

    private taskListWhere(filter: { status?: RuntimeTaskStatus; kind?: string; model?: string; scope?: "all" | "canvas" | "image" | "video"; projectId?: string; parentThreadId?: string; nodeIds?: string[]; segmentIds?: string[]; limit?: number; offset?: number } = {}): { where: string; values: Array<string | number>; limit: number; offset: number } {
        const clauses: string[] = [];
        const values: Array<string | number> = [];
        if (filter.status) { clauses.push("status = ?"); values.push(filter.status); }
        if (filter.kind) { clauses.push("kind = ?"); values.push(filter.kind); }
        if (filter.model) { clauses.push("model = ?"); values.push(filter.model); }
        if (filter.projectId) { clauses.push("project_id = ?"); values.push(filter.projectId); }
        if (filter.parentThreadId) { clauses.push(`json_extract(stored_json_text(input_json), '$.parentThreadId') = ?`); values.push(filter.parentThreadId); }
        if (filter.scope === "canvas") clauses.push("project_id IS NOT NULL");
        if (filter.scope === "image") clauses.push("is_image = 1");
        if (filter.scope === "video") clauses.push("is_video = 1");
        if (filter.nodeIds?.length) {
            clauses.push(`node_id IN (${filter.nodeIds.map(() => "?").join(",")})`);
            values.push(...filter.nodeIds.map(String));
        }
        if (filter.segmentIds?.length) {
            clauses.push(`segment_id IN (${filter.segmentIds.map(() => "?").join(",")})`);
            values.push(...filter.segmentIds.map(String));
        }
        return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", values, limit: Math.max(1, Math.min(500, Number(filter.limit || 500))), offset: Math.max(0, Number(filter.offset || 0)) };
    }

    listTasks(filter: { status?: RuntimeTaskStatus; kind?: string; model?: string; scope?: "all" | "canvas" | "image" | "video"; projectId?: string; parentThreadId?: string; nodeIds?: string[]; segmentIds?: string[]; limit?: number; offset?: number } = {}): RuntimeTask[] {
        const { where, values, limit, offset } = this.taskListWhere(filter);
        const rows = this.db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...values, limit, offset) as Array<Record<string, unknown>>;
        return rows.map((row) => this.taskFromRow(row));
    }

    /** 在跑任务的轻量绑定索引：只读状态与节点/段身份，供引用段反查判断跳过，避免逐段解码大任务行。 */
    listActiveTaskBindings(): Array<{ projectId: string; nodeIds: string[]; segmentIds: string[] }> {
        const rows = this.db.prepare("SELECT project_id AS projectId, node_id AS nodeId, segment_id AS segmentId, input_json AS inputJson FROM tasks WHERE status IN ('queued', 'running', 'awaiting_confirmation')").all() as Array<Record<string, unknown>>;
        return rows.map((row) => {
            let input: Record<string, unknown> = {};
            if (row.inputJson != null) {
                try { const parsed = decodeStoredJson<unknown>(row.inputJson); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed as Record<string, unknown>; } catch { /* 坏行不阻断反查 */ }
            }
            const ids = (value: unknown) => value === undefined || value === null ? [] : [String(value)];
            return {
                projectId: String(row.projectId || ""),
                nodeIds: [...new Set([...ids(row.nodeId), ...ids(input.nodeId)])],
                segmentIds: [...new Set([...ids(row.segmentId), ...ids(input.segmentId)])],
            };
        });
    }

    listCanvasTaskModelUsage(): Array<{ model: string; channelId: string; count: number }> {
        // params_json / input_json 可能是旧 TEXT 或 gzip BLOB（大参数经 updateTask 压缩）。
        // 直接 json_extract(BLOB) 会让 SQLite 抛 malformed JSON，整个统计接口 500。
        return this.db.prepare(`SELECT model,
            COALESCE(
                NULLIF(CASE WHEN json_valid(params) THEN json_extract(params, '$.channelId') END, ''),
                NULLIF(CASE WHEN json_valid(input) THEN json_extract(input, '$.channelId') END, ''),
                ''
            ) AS channelId,
            COUNT(*) AS count
            FROM (
                SELECT model, stored_json_text(params_json) AS params, stored_json_text(input_json) AS input
                FROM tasks WHERE project_id IS NOT NULL AND model IS NOT NULL AND model != ''
            )
            GROUP BY model, channelId`).all() as Array<{ model: string; channelId: string; count: number }>;
    }

    /**
     * 任务列表「摘要」投影：只保留卡片渲染所需标量 + 输出媒体引用，裁掉多 MB 的 input/params 大列。
     * 供首页、全局任务按钮、制作工作台等纯展示场景用；导出、任务中心和单任务详情仍走 list()。
     * 返回值在结构上就是合法的 RuntimeTask（重字段均为可选），可直接复用前端类型。
     */
    listTaskSummaries(filter: { taskIds?: string[]; status?: RuntimeTaskStatus; kind?: string; model?: string; scope?: "all" | "canvas" | "image" | "video"; projectId?: string; parentThreadId?: string; nodeIds?: string[]; segmentIds?: string[]; limit?: number; offset?: number } = {}): RuntimeTask[] {
        const { where, values, limit, offset } = this.taskListWhere(filter);
        // Materialize only IDs. Decoding inside the ordered SELECT can touch
        // every matching row even when LIMIT returns just a handful of tasks.
        // Exact-ID reads retain the caller's ordering and repetitions.
        const exact = filter.taskIds;
        const page = exact
            ? "SELECT value AS task_id, key AS ord FROM json_each(?)"
            : `SELECT id AS task_id FROM tasks ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`;
        const rows = this.db.prepare(`WITH page AS MATERIALIZED (${page})
            SELECT id, kind, status, progress, error, created_at, updated_at, project_id, node_id, segment_id, model, result_json,
            CASE WHEN typeof(params_json) = 'blob' THEN json_extract(stored_json_text(params_json), '$.parentTaskId', '$.waitReason')
                WHEN json_valid(params_json) THEN json_extract(params_json, '$.parentTaskId', '$.waitReason')
                ELSE '[null,null]' END AS params_summary_json,
            CASE WHEN typeof(input_json) = 'blob' THEN json_extract(stored_json_text(input_json), '$.projectId', '$.scope')
                WHEN json_valid(input_json) THEN json_extract(input_json, '$.projectId', '$.scope')
                ELSE '[null,null]' END AS input_summary_json
            FROM page JOIN tasks ON tasks.id = page.task_id
            ORDER BY ${exact ? "page.ord" : "created_at DESC, id DESC"}`)
            .all(...(exact ? [JSON.stringify(exact)] : [...values, limit, offset])) as Array<Record<string, unknown>>;
        return rows.map((row) => {
            const [projectId, scope] = JSON.parse(String(row.input_summary_json)) as unknown[];
            const [parentTaskId, waitReason] = JSON.parse(String(row.params_summary_json)) as unknown[];
            const inputScope = typeof scope === "string" && scope ? scope : undefined;
            const inputProjectId = typeof projectId === "string" && projectId ? projectId : undefined;
            const result = row.result_json ? parseJsonObject(row.result_json) : null;
            const outputs = result && Array.isArray(result.media)
                ? (result.media as Array<Record<string, unknown>>).filter((item) => item && typeof item === "object")
                : result && Array.isArray(result.images)
                    ? (result.images as Array<Record<string, unknown>>).filter((item) => item && typeof item === "object")
                    : [];
            // 文本结果体积小且是首页对话工作台/任务中心的唯一展示内容，摘要保留；
            // prompt/params 等大字段仍不入响应体。
            const texts = result && Array.isArray(result.texts) ? result.texts : [];
            const kind = String(row.kind);
            return {
                id: String(row.id), kind,
                status: String(row.status) as RuntimeTaskStatus,
                progress: Number(row.progress),
                // projectId 用反范式列（创建时已按 input||params||binding 归一化），缺失再退回 input.projectId。
                projectId: String(row.project_id || "") || inputProjectId || undefined,
                nodeId: String(row.node_id || "") || undefined,
                segmentId: String(row.segment_id || "") || undefined,
                model: String(row.model || "") || undefined,
                parentTaskId: String(parentTaskId || "") || undefined,
                executor: kind.startsWith("comfyui:") ? "comfy" : kind,
                // Only routing identifiers and the current channel wait, not prompt/params blobs.
                // An explicitly empty wait clears older channel-wait evidence.
                input: inputProjectId || inputScope ? { ...(inputProjectId ? { projectId: inputProjectId } : {}), ...(inputScope ? { scope: inputScope } : {}) } : {},
                params: typeof waitReason === "string" ? { waitReason } : {},
                result: texts.length ? { texts } : null,
                outputs,
                error: row.error ? String(row.error) : null,
                createdAt: String(row.created_at),
                updatedAt: String(row.updated_at),
            };
        });
    }

    private taskFromRow(row: Record<string, unknown>): RuntimeTask {
        const input = parseJsonObject(row.input_json);
        const params = parseJsonObject(row.params_json);
        // 插件文本等调用把归属节点/Clip 放在 input.params 里（顶层 nodeId 会触发画布回写绑定，不能放）
        const inputParams = input.params && typeof input.params === "object" && !Array.isArray(input.params) ? input.params as Record<string, unknown> : {};
        const result = row.result_json ? parseJsonObject(row.result_json) : null;
        const binding = params.canvasBinding && typeof params.canvasBinding === "object" && !Array.isArray(params.canvasBinding)
            ? params.canvasBinding as Record<string, unknown> : {};
        const outputs = result && Array.isArray(result.media) ? result.media.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>
            : result && Array.isArray(result.images) ? result.images.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>> : [];
        return {
            id: String(row.id), kind: String(row.kind),
            status: String(row.status) as RuntimeTaskStatus,
            progress: Number(row.progress),
            input, params, result,
            error: row.error ? String(row.error) : null,
            createdAt: String(row.created_at),
            updatedAt: String(row.updated_at),
            parentTaskId: String(params.parentTaskId || "") || undefined,
            projectId: String(input.projectId || params.projectId || binding.projectId || "") || undefined,
            nodeId: String(input.nodeId || inputParams.nodeId || params.nodeId || binding.nodeId || "") || undefined,
            segmentId: String(input.segmentId || inputParams.segmentId || params.segmentId || binding.segmentId || "") || undefined,
            executor: String(params.executor || (String(row.kind).startsWith("comfyui:") ? "comfy" : String(row.kind))) || undefined,
            model: String(params.model || params.modelName || input.model || "") || undefined,
            outputs,
        };
    }


    /**
     * 历史维护：把旧任务和生成日志中的内联媒体改成摘要。
     * 只修改 JSON 字段，不删除媒体文件，也不改变任务状态和业务关联。
     */
    redactLegacyInlineMedia() {
        let tasks = 0;
        let logs = 0;
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const taskRows = this.db.prepare("SELECT id, input_json, params_json, result_json FROM tasks").all() as Array<Record<string, unknown>>;
            for (const row of taskRows) {
                const input = redactJsonColumn(row.input_json);
                const params = redactJsonColumn(row.params_json);
                const result = row.result_json == null ? null : redactJsonColumn(row.result_json);
                if (!input.changed && !params.changed && !result?.changed) continue;
                this.db.prepare("UPDATE tasks SET input_json = ?, params_json = ?, result_json = ? WHERE id = ?")
                    .run(input.changed ? encodeStoredJson(JSON.parse(input.json)) : row.input_json as StoredJson, params.json, result?.json ?? null, String(row.id));
                tasks++;
            }

            const logRows = this.db.prepare("SELECT id, references_json, params_json, outputs_json FROM generation_logs").all() as Array<Record<string, unknown>>;
            for (const row of logRows) {
                const references = redactJsonColumn(row.references_json);
                const params = redactJsonColumn(row.params_json);
                const outputs = redactJsonColumn(row.outputs_json);
                if (!references.changed && !params.changed && !outputs.changed) continue;
                this.db.prepare("UPDATE generation_logs SET references_json = ?, params_json = ?, outputs_json = ? WHERE id = ?")
                    .run(references.json, params.json, outputs.json, String(row.id));
                logs++;
            }
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
        return { tasks, logs };
    }

    addTaskEvent(taskId: string, type: string, payload: Record<string, unknown>): RuntimeTaskEvent {
        const createdAt = new Date().toISOString();
        const result = this.db.prepare(
            "INSERT INTO task_events (task_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)"
        ).run(taskId, type, JSON.stringify(payload), createdAt) as { lastInsertRowid: number };
        return { id: Number(result.lastInsertRowid), taskId, type, payload, createdAt };
    }

    listTaskEvents(taskId: string, after = 0): RuntimeTaskEvent[] {
        const rows = this.db.prepare(
            "SELECT * FROM task_events WHERE task_id = ? AND id > ? ORDER BY id ASC"
        ).all(taskId, after) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
            id: Number(row.id), taskId: String(row.task_id), type: String(row.type),
            payload: parseJsonObject(row.payload_json), createdAt: String(row.created_at),
        }));
    }

    // ── 写请求幂等回执 ────────────────────────────────────────────────────

    getOperationReceipt(operationId: string, scope: string, requestHash: string): Record<string, unknown> | null {
        const row = this.db.prepare("SELECT request_hash, receipt_json FROM drama_operation_receipts WHERE operation_id = ? AND scope = ?")
            .get(operationId, scope) as { request_hash?: string; receipt_json?: string } | undefined;
        if (!row) return null;
        if (String(row.request_hash || "") !== requestHash) return null;
        try { return JSON.parse(String(row.receipt_json || "null")) as Record<string, unknown>; } catch { return null; }
    }

    getOperationReceiptHash(operationId: string, scope: string): string | null {
        const row = this.db.prepare("SELECT request_hash FROM drama_operation_receipts WHERE operation_id = ? AND scope = ?")
            .get(operationId, scope) as { request_hash?: string } | undefined;
        return row ? String(row.request_hash || "") : null;
    }

    putOperationReceipt(operationId: string, scope: string, requestHash: string, receipt: Record<string, unknown>): void {
        this.db.prepare(
            "INSERT INTO drama_operation_receipts (operation_id, scope, request_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT(operation_id) DO UPDATE SET request_hash = excluded.request_hash, receipt_json = excluded.receipt_json"
        ).run(operationId, scope, requestHash, JSON.stringify(receipt), new Date().toISOString());
    }

    // ── runtime_settings ──────────────────────────────────────────────────

    getSetting(key: string): unknown {
        const row = this.db.prepare("SELECT value_json FROM runtime_settings WHERE key = ?").get(key) as { value_json?: string } | undefined;
        if (!row?.value_json) return undefined;
        try { return JSON.parse(row.value_json); } catch { return undefined; }
    }

    setSetting(key: string, value: unknown) {
        this.db.prepare(
            "INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
        ).run(key, JSON.stringify(value), new Date().toISOString());
    }

    deleteSetting(key: string) {
        this.db.prepare("DELETE FROM runtime_settings WHERE key = ?").run(key);
    }
}


function redactJsonColumn(value: unknown) {
    const json = value instanceof Uint8Array ? storedJsonText(value) : String(value ?? "");
    if (!json) return { json, changed: false };
    try {
        const parsed = JSON.parse(json);
        const redacted = redactInlineMedia(parsed);
        const next = JSON.stringify(redacted);
        return { json: next, changed: next !== json };
    } catch {
        // 损坏 JSON 不在本次维护范围内，保留原值，避免扩大影响面。
        return { json, changed: false };
    }
}

/** 图片结果节点尺寸：收口到图片节点默认尺寸（340×240）包围盒并保持原始宽高比；无有效宽高时用默认尺寸。 */
function fitImageNodeSize(width: number, height: number) {
    if (!(width > 0) || !(height > 0)) return { width: 340, height: 240 };
    const scale = Math.min(1, 340 / width, 240 / height);
    return { width: width * scale, height: height * scale };
}

function canvasMediaSourceStatus(project: CanvasProject, nodeId: string, sourceNodeId: string | undefined, taskId: string, status: string): CanvasOperation[] {
    if (!sourceNodeId || sourceNodeId === nodeId) return [];
    const source = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === sourceNodeId) as Record<string, any> | undefined;
    if (source?.type !== "config" || source.metadata?.runtimeTaskId !== taskId) return [];
    return [{ type: "update_node", id: sourceNodeId, metadata: { status }, metadataDelete: ["runtimeTaskId", "errorDetails"] }];
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ── Row mappers ───────────────────────────────────────────────────────────────

function assetFromRow(row: Record<string, unknown>): Asset {
    return {
        id: String(row.id),
        kind: String(row.kind),
        title: String(row.title),
        coverUrl: String(row.cover_url || ""),
        tags: parseJsonArray(row.tags_json) as string[],
        folderId: row.folder_id ? String(row.folder_id) : null,
        dramaId: row.drama_id ? String(row.drama_id) : null,
        data: parseJsonObject(row.data_json),
        note: row.note ? String(row.note) : null,
        source: row.source ? String(row.source) : null,
        metadata: parseJsonObject(row.metadata_json),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    };
}
