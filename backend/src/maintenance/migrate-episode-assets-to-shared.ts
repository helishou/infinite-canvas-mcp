/**
 * 把剧目下分集资产（角色/场景/道具）迁到共享资产画布为权威节点：
 *  - 每个唯一资产在共享画布建实体节点（character/scene/prop），承载 canonical 图 + productionAssetId。
 *  - 每集现有 asset_plan 就地写 sharedSource（保留原 asset_id，不改 ID、不删卡、不重建 subject）。
 *  - 每集实体节点 metadata 就地写 sharedAssetReference，指向共享节点（写通过）。
 * 之后共享节点改图由 syncSharedProductionOwners 按 sourceNode 匹配、写回原 assetId，段绑定不动。
 *
 * 跨集同 ID 但图片不同的资产：canonical 取集号最小的那集（最早集）。
 *
 * 用法：
 *   tsx src/maintenance/migrate-episode-assets-to-shared.ts                     # dry-run（读真实库）
 *   tsx src/maintenance/migrate-episode-assets-to-shared.ts --db <path>          # 指定库 dry-run
 *   tsx src/maintenance/migrate-episode-assets-to-shared.ts --db <path> --apply  # 需先停后端
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "../db.js";
import { CONFIG_FILE, DB_FILE, DEFAULT_PORT } from "../config.js";
import { createDatabaseSnapshot } from "../database-snapshots.js";
import { withoutDirectorProjection } from "../drama/director.js";

const DRAMA = "VamH8sPw4qM_1H3Y0zWVb";
const ENTITY_KINDS = new Set(["character", "scene", "prop"]);
type Row = Record<string, any>;
type EpisodeAsset = { episodeId: string; episodeNo: number; canvasId: string; assetId: string; kind: string;
    name: string; entityId: string; storageKey: string; sha256: string; nodeId: string; draftRev: number };
type Plan = { canonical: Map<string, EpisodeAsset>; perEpisode: EpisodeAsset[]; conflicts: Array<{ assetId: string; episodes: number[]; chosen: number }>;
    skipped: Array<{ assetId: string; reason: string }> };

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const dbIdx = args.indexOf("--db");
const targetDb = dbIdx >= 0 ? String(args[dbIdx + 1]) : DB_FILE;

function parse(value: unknown): Row {
    try { return typeof value === "string" ? JSON.parse(value) : (value as Row) || {}; } catch { return {}; }
}
function str(v: unknown): string { return typeof v === "string" ? v : v == null ? "" : String(v); }

function buildPlan(reader: DatabaseSync): Plan {
    const drama = reader.prepare("SELECT folder_id, shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get(DRAMA) as Row | undefined;
    if (!drama?.shared_asset_canvas_id) throw new Error("剧目没有共享资产画布");
    const sharedCanvasId = String(drama.shared_asset_canvas_id);
    const eps = reader.prepare("SELECT id, episode_number, canvas_id FROM drama_episodes WHERE drama_id=? ORDER BY episode_number").all(DRAMA) as Row[];
    const byAsset = new Map<string, EpisodeAsset[]>();
    const skipped: Plan["skipped"] = [];
    for (const ep of eps) {
        const row = reader.prepare("SELECT revision, draft_json FROM episode_productions WHERE episode_id=?").get(String(ep.id)) as Row | undefined;
        if (!row) continue;
        const draft = parse(row.draft_json), director = draft.director || {};
        const source = director.source || {}, assets = director.assets || {};
        for (const plan of (Array.isArray(source.asset_plan) ? source.asset_plan : []) as Row[]) {
            const assetId = str(plan.id || plan.asset_id), kind = str(plan.kind || plan.asset_kind).toLowerCase();
            if (!assetId.startsWith("asset-") || !ENTITY_KINDS.has(kind)) continue;
            // 幂等：已接共享来源的资产卡直接跳过（不覆盖用户后续选的版本）。
            if (plan.sharedSource) { skipped.push({ assetId, reason: `ep${ep.episode_number} 已接共享来源` }); continue; }
            const asset = assets[assetId] || {};
            const storageKey = str(asset.storageKey || asset.storage_key), sha256 = str(asset.sha256);
            if (!storageKey) { skipped.push({ assetId, reason: `ep${ep.episode_number} 无归档图` }); continue; }
            const item: EpisodeAsset = { episodeId: String(ep.id), episodeNo: Number(ep.episode_number), canvasId: String(ep.canvas_id),
                assetId, kind, name: str(plan.asset_name || plan.name || assetId), entityId: str(plan.entity_id || assetId),
                storageKey, sha256, nodeId: str(asset.nodeId || ""), draftRev: Number(row.revision) };
            byAsset.set(assetId, [...(byAsset.get(assetId) || []), item]);
        }
    }
    const canonical = new Map<string, EpisodeAsset>();
    const conflicts: Plan["conflicts"] = [];
    for (const [assetId, list] of byAsset) {
        const images = new Set(list.map(x => x.storageKey));
        if (images.size > 1) conflicts.push({ assetId, episodes: list.map(x => x.episodeNo), chosen: Math.min(...list.map(x => x.episodeNo)) });
        const chosen = list.find(x => x.episodeNo === Math.min(...list.map(y => y.episodeNo)))!;
        canonical.set(assetId, chosen);
    }
    return { canonical, perEpisode: [...byAsset.values()].flat(), conflicts, skipped };
}

const reader = new DatabaseSync(targetDb, { readOnly: true });
let plan: Plan;
try { plan = buildPlan(reader); } finally { reader.close(); }
const summary = { uniqueAssets: plan.canonical.size, episodeBindings: plan.perEpisode.length,
    conflicts: plan.conflicts, skipped: plan.skipped.length,
    byKind: [...plan.canonical.values()].reduce<Record<string, number>>((a, x) => { a[x.kind] = (a[x.kind] || 0) + 1; return a; }, {}) };
if (!apply) { console.log(JSON.stringify({ ok: true, dryRun: true, targetDb, summary }, null, 2)); process.exit(0); }

async function assertBackendStopped() {
    let port = DEFAULT_PORT;
    try { port = Number(JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).port) || DEFAULT_PORT; } catch { /* default */ }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 900);
    try {
        await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
        throw new Error(`Backend 正在监听 127.0.0.1:${port}；迁移需在服务停止时运行`);
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("Backend 正在监听")) throw error;
        const cause = (error as NodeJS.ErrnoException).cause as NodeJS.ErrnoException | undefined;
        const code = typeof cause?.code === "string" ? cause.code : undefined;
        if (controller.signal.aborted || !code || !["ECONNREFUSED", "ECONNRESET", "ENOTFOUND"].includes(code)) throw new Error("无法确认 Backend 已停止，拒绝迁移");
    } finally { clearTimeout(timer); }
}

if (!args.includes("--skip-stop-check")) await assertBackendStopped();
const db = new BackendDatabase(targetDb);
const applied: Array<{ assetId: string; sharedNodeId: string; episodes: string[] }> = [];
try {
    const backup = createDatabaseSnapshot(db.db, targetDb, "pre-episode-assets-to-shared");
    const check = new DatabaseSync(backup, { readOnly: true });
    try { if (check.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error("备份完整性检查失败"); } finally { check.close(); }

    const drama = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get(DRAMA) as Row;
    const sharedCanvasId = String(drama.shared_asset_canvas_id);
    const sharedProject = db.getCanvasProject(sharedCanvasId);
    if (!sharedProject) throw new Error("共享画布不存在");
    const sharedNodes = (sharedProject.nodes as Row[]) || [];
    const sharedByPaid = new Map<string, string>();
    for (const n of sharedNodes) {
        const paid = str(n.metadata?.productionAssetId || n.metadata?.characterAssetId || n.metadata?.sharedLibraryAssetId);
        if (paid) sharedByPaid.set(paid, String(n.id));
    }

    // 1) 每个唯一资产：确保共享画布有 canonical 实体节点。
    for (const [assetId, canonical] of plan.canonical) {
        let sharedNodeId = sharedByPaid.get(assetId);
        if (!sharedNodeId) {
            sharedNodeId = `shared-import-${assetId.replace(/^asset-/, "")}-${canonical.kind}`;
            const nameField = canonical.kind === "character" ? "characterName" : canonical.kind === "scene" ? "sceneName" : "propName";
            const descField = canonical.kind === "character" ? "characterDescription" : canonical.kind === "scene" ? "sceneDescription" : "propDescription";
            const media = { url: `/media/${encodeURIComponent(canonical.storageKey)}`, storageKey: canonical.storageKey, mimeType: "image/png" };
            const md: Row = { productionAssetId: assetId, content: media.url, storageKey: canonical.storageKey,
                [nameField]: canonical.name, [descField]: "" };
            if (canonical.kind === "character") { md.characterImages = [media]; md.characterPrimaryIndex = 0; }
            else if (canonical.kind === "scene") md.sceneImage = media;
            else md.propImage = media;
            db.applyCanvasProjectOperations(sharedCanvasId, undefined, [{ type: "add_node", id: sharedNodeId, nodeType: canonical.kind,
                title: canonical.name, position: { x: 0, y: 0 }, width: 340, height: 260, metadata: md } as any],
                { operationId: `migrate-shared-node:${assetId}`, runtimeWrite: true,
                  source: { kind: "system", clientId: "maintenance:episode-to-shared", label: "存量资产迁共享" } });
            sharedByPaid.set(assetId, sharedNodeId);
        }
        applied.push({ assetId, sharedNodeId, episodes: [] });
    }

    // 2) 每集：就地写 sharedSource 到 asset_plan + sharedAssetReference 到实体节点，保留原 assetId。
    const source = { dramaId: DRAMA };
    const byEpisode = new Map<string, EpisodeAsset[]>();
    for (const item of plan.perEpisode) byEpisode.set(item.episodeId, [...(byEpisode.get(item.episodeId) || []), item]);
    for (const [episodeId, items] of byEpisode) {
        const row = db.db.prepare("SELECT revision, draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as Row;
        const draft = parse(row.draft_json), director = draft.director || {};
        const srcData = director.source || {};
        const canvas = db.getCanvasProject(items[0].canvasId) as Row | undefined;
        const nodes = ((canvas?.nodes || []) as Row[]);
        const nodeById = new Map(nodes.map(n => [str(n.id), n]));
        for (const item of items) {
            const sharedNodeId = sharedByPaid.get(item.assetId);
            if (!sharedNodeId) continue;
            const sharedSource = { ...source, assetId: item.assetId, sourceProjectId: sharedCanvasId, sourceNodeId: sharedNodeId };
            // asset_plan 就地补 sharedSource
            for (const p of (Array.isArray(srcData.asset_plan) ? srcData.asset_plan : []) as Row[]) {
                if (str(p.id || p.asset_id) === item.assetId) p.sharedSource = sharedSource;
            }
            // 实体节点就地补 sharedAssetReference（写通过）
            const node = nodeById.get(item.nodeId);
            if (node) {
                node.metadata = { ...(node.metadata || {}), sharedAssetReference: { ...sharedSource, writeThrough: true } };
            }
        }
        // 写回 draft_json（保留存储格式）与画布节点
        director.source = srcData; draft.director = director;
        db.db.prepare("UPDATE episode_productions SET revision=?,draft_json=?,updated_at=? WHERE episode_id=?")
            .run(Number(row.revision) + 1, JSON.stringify(withoutDirectorProjection(draft as any)), new Date().toISOString(), episodeId);
        const nodeOps = items.filter(i => nodeById.has(i.nodeId)).map(i => ({ type: "update_node", id: i.nodeId, metadata: (nodeById.get(i.nodeId)!).metadata } as any));
        if (nodeOps.length) db.applyCanvasProjectOperations(items[0].canvasId, undefined, nodeOps,
            { operationId: `migrate-shared-ref:${episodeId}`, runtimeWrite: true,
              source: { kind: "system", clientId: "maintenance:episode-to-shared", label: "存量资产接共享引用" } });
        for (const item of items) { const rec = applied.find(a => a.assetId === item.assetId); if (rec) rec.episodes.push(episodeId); }
    }
    console.log(JSON.stringify({ ok: true, dryRun: false, backup, summary, applied, skipped: plan.skipped }, null, 2));
} finally { db.close(); }
