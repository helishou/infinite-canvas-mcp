import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { assetField, sameAssetValue, setAssetField, sharedAssetFields, type AssetNode, type SharedAssetSource } from "@basketikun/canvas-agent/shared-asset-reference";
import type { BackendDatabase, CanvasProject } from "../db.js";
import { readOrderedNodes, readProjectHeader } from "../stores/canvas-project-storage.js";
import { assetConsumers, effectiveSourceNode, projectSharedSource, retireMissingProjectionSource, sourceOf, sharedProjectionNodeIds, sharedProjectionRecords } from "./drama-asset-library.js";
import type { CanvasCommit } from "./collaboration.js";

const LEASE_MS = 30_000;
const INDEX = "";
type Event = { id: number; project_id: string; node_id: string; asset_id: string; drama_id: string; kind: string; source_revision: number; identity_revision: number; previous_json: string; originating_project: string | null };
type Claim = { event_id: number; target: string; claim_token: string; attempts: number };
type Change = NonNullable<CanvasCommit["productionUpdates"]>[number];

function transaction<T>(sql: DatabaseSync, work: () => T): T {
    sql.exec("BEGIN IMMEDIATE");
    try { const result = work(); sql.exec("COMMIT"); return result; }
    catch (error) { if (sql.isTransaction) sql.exec("ROLLBACK"); throw error; }
}

function identity(sql: DatabaseSync, project: string, node: string) {
    return sql.prepare("SELECT identity_revision,state FROM shared_asset_identities WHERE source_project_id=? AND source_node_id=?")
        .get(project,node) as { identity_revision: number; state: string } | undefined;
}

/** After authoritative directory sync and before the operation receipt/commit. Never enqueue a full canvas or a consumer list here. */
export function enqueueSharedProjections(db: BackendDatabase, before: CanvasProject, after: CanvasProject, origin?: string) {
    const sql = db.db;
    if (!sql.isTransaction) throw new Error("共享投影必须与源编辑在同一事务内登记");
    const records = db.listSharedAssetRecordsForProject(after.id);
    const events: number[] = [];
    if (!records.length) return events;
    const byId = (project: CanvasProject) => new Map((project.nodes as AssetNode[]).map(node => [node.id, node]));
    const a = byId(before), b = byId(after);
    const activeRecords = new Set(sharedProjectionRecords(db,after.id).map(record => record.id));
    for (const record of records) {
        const source = sourceOf(record);
        if (!source || source.sourceProjectId !== after.id) continue;
        const id = source.sourceNodeId, oldRaw = a.get(id), raw = b.get(id);
        if (!raw) { if (oldRaw) retireMissingProjectionSource(db, source, record.id); continue; }
        if (!activeRecords.has(record.id)) continue;
        const current = effectiveSourceNode(raw, record.kind);
        if (oldRaw && sameAssetValue(oldRaw,raw)) continue;
        const old = oldRaw && effectiveSourceNode(oldRaw, record.kind);
        const fields = sharedAssetFields(current.type);
        if (old && fields.every(k => sameAssetValue(assetField(old,k), assetField(current,k)))) continue;
        const binding = identity(sql, after.id, id);
        if (binding && binding.state !== "active") continue;
        // Before-image is evidence only. Replay always resolves its new value from the latest source,
        // never from a saved event. Do not store executor config, generation history or node layout.
        const previous: AssetNode | null = old ? { id, type: old.type } : null;
        if (previous && old) for (const k of fields) setAssetField(previous, k, assetField(old,k));
        sql.prepare("UPDATE assets SET title=?,updated_at=? WHERE id=? AND title<>?").run(current.title || "", String(after.updatedAt),record.id,current.title || "");
        const row = sql.prepare(`INSERT INTO shared_asset_projection_outbox(project_id,node_id,asset_id,drama_id,kind,source_revision,identity_revision,previous_json,originating_project)
            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,node_id,asset_id,source_revision) DO NOTHING RETURNING id`)
            .get(after.id,id,record.id,source.dramaId,record.kind,Number(after.revision),binding?.identity_revision || 0, JSON.stringify(previous),origin ?? null);
        if (!row) continue;
        events.push(Number(row.id));
        sql.prepare("INSERT INTO shared_asset_projection_jobs(event_id,target) VALUES(?,?)").run(Number(row.id),INDEX);
    }
    return events;
}

export function claimSharedProjection(sql: DatabaseSync, now = Date.now(), ids?: number[]): Claim | undefined {
    if (ids && !ids.length) return;
    const filter = ids ? " AND event_id IN ("+ids.map(()=>"?").join(",")+")" : "";
    // Read without a write lock when idle. The guarded UPDATE is the claim across processes.
    const job = sql.prepare("SELECT event_id,target FROM shared_asset_projection_jobs WHERE due<=?"+filter+" ORDER BY due,event_id,target LIMIT 1").get(now,...(ids || []));
    if (!job) return;
    const token = randomUUID();
    return sql.prepare("UPDATE shared_asset_projection_jobs SET claim_token=?,due=? WHERE event_id=? AND target=? AND due<=? RETURNING event_id,target,claim_token,attempts")
        .get(token, now+LEASE_MS,job.event_id,job.target,now) as Claim | undefined;
}

function consumers(db: BackendDatabase, s: SharedAssetSource) {
    const targets = new Map<string, string>();
    for (const {projectId} of assetConsumers(db,s,true)) {
        if (projectId !== s.sourceProjectId) targets.set(projectId, JSON.stringify([projectId,null]));
    }
    // Include opted-in production drafts even if the canvas node does not yet exist.
    // Query only owners with an exact source tuple; do not materialize unrelated draft JSON in JS.
    const ownerSql = `SELECT e.id,e.canvas_id FROM drama_episodes e JOIN episode_productions p ON p.episode_id=e.id
        WHERE e.drama_id=? AND COALESCE(p.archived_at,'')=''`;
    let owners;
    try {
        owners = db.db.prepare(ownerSql+` AND EXISTS (
            SELECT 1 FROM json_each(stored_json_text(p.draft_json),'$.director.source.asset_plan') a
            WHERE json_extract(a.value,'$.sharedSource.sourceProjectId')=?
                AND json_extract(a.value,'$.sharedSource.sourceNodeId') IN (SELECT value FROM json_each(?)))`)
            .all(s.dramaId,s.sourceProjectId,JSON.stringify(sharedProjectionNodeIds(db,s)));
    } catch {
        // A corrupted owner cannot starve every other projection. Each same-drama owner
        // now gets an independent retryable job; its draft and identity are checked on claim.
        owners = db.db.prepare(ownerSql).all(s.dramaId);
    }
    for (const owner of owners) targets.set(owner.canvas_id ? String(owner.canvas_id) : JSON.stringify([null,owner.id]), JSON.stringify([owner.canvas_id,owner.id]));
    return new Set(targets.values());
}

export function runSharedProjectionClaim(db: BackendDatabase, claim: Claim, clock = Date.now) {
    const sql = db.db, commits: CanvasCommit[] = [], updates: Change[] = [];
    try {
        transaction(sql, () => {
            const event = sql.prepare(`SELECT e.* FROM shared_asset_projection_jobs j JOIN shared_asset_projection_outbox e ON e.id=j.event_id
                WHERE j.event_id=? AND j.target=? AND j.claim_token=? AND j.due>?`).get(claim.event_id,claim.target,claim.claim_token,clock()) as Event | undefined;
            if (!event) return;
            const source = sourceOf(db.getAssetRecord(event.asset_id)), binding = identity(sql,event.project_id,event.node_id);
            // Retired or moved source, deleted record, different incarnation, moved owner: ack without any write to consumers.
            if (source && source.dramaId === event.drama_id && source.sourceProjectId === event.project_id && source.sourceNodeId === event.node_id
                && (!binding || binding.state === "active") && (binding?.identity_revision || 0) === event.identity_revision) {
                if (claim.target === INDEX) {
                    const ins = sql.prepare("INSERT INTO shared_asset_projection_jobs(event_id,target) VALUES(?,?) ON CONFLICT DO NOTHING");
                    for (const target of consumers(db,source)) ins.run(event.id,target);
                } else {
                    const [projectId,episodeId]: [string|null,string|null] = JSON.parse(claim.target);
                    const owner = episodeId && db.getDramaEpisode(episodeId);
                    const cursor = sql.prepare("SELECT identity_revision,source_revision FROM shared_asset_projection_cursors WHERE project_id=? AND node_id=? AND asset_id=? AND target=?")
                        .get(event.project_id,event.node_id,event.asset_id,claim.target);
                    if ((!episodeId || (owner && owner.dramaId === source.dramaId && (owner.canvasId ?? null) === projectId))
                        && (!projectId || !db.archivedEpisodeForCanvas(projectId))
                        && !(cursor && Number(cursor.identity_revision) === event.identity_revision && Number(cursor.source_revision) >= event.source_revision)) {
                        const node = readOrderedNodes(sql,event.project_id,[event.node_id])[0] as AssetNode | undefined;
                        if (node) {
                            const latest = Number(readProjectHeader(sql,event.project_id)?.revision || 0);
                            if (latest < event.source_revision) throw new Error("共享源当前修订早于投影回执");
                            // If revision N+1 ran before N, diff the oldest outstanding baseline -> live.
                            // Otherwise an A->B change to one field could get lost under a B->C change to another.
                            const prior = sql.prepare(`SELECT previous_json FROM shared_asset_projection_outbox
                                WHERE project_id=? AND node_id=? AND asset_id=? AND identity_revision=? AND source_revision>?
                                ORDER BY source_revision LIMIT 1`).get(event.project_id,event.node_id,event.asset_id,event.identity_revision,
                                    cursor && Number(cursor.identity_revision) === event.identity_revision ? Number(cursor.source_revision) : -1);
                            const previous = JSON.parse(String(prior?.previous_json ?? event.previous_json)) as AssetNode | null;
                            updates.push(...projectSharedSource(db,source,effectiveSourceNode(node,event.kind),previous || undefined,
                                commits,event.originating_project ?? undefined,false,{projectId: projectId ?? undefined,episodeId}));
                            sql.prepare(`INSERT INTO shared_asset_projection_cursors(project_id,node_id,asset_id,target,identity_revision,source_revision) VALUES(?,?,?,?,?,?)
                                ON CONFLICT(project_id,node_id,asset_id,target) DO UPDATE SET identity_revision=excluded.identity_revision,source_revision=excluded.source_revision`)
                                .run(event.project_id,event.node_id,event.asset_id,claim.target,event.identity_revision,latest);
                        }
                    }
                }
            }
            // Same SQLite commit for all consumer writes, progress and ack. Never emit rolled-back notifications.
            sql.prepare("DELETE FROM shared_asset_projection_jobs WHERE event_id=? AND target=? AND claim_token=?").run(event.id,claim.target,claim.claim_token);
            sql.prepare("DELETE FROM shared_asset_projection_outbox WHERE id=? AND NOT EXISTS(SELECT 1 FROM shared_asset_projection_jobs WHERE event_id=?)").run(event.id,event.id);
        });
        return { commits, updates };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sql.prepare("UPDATE shared_asset_projection_jobs SET attempts=attempts+1,claim_token=NULL,due=?,last_error=? WHERE event_id=? AND target=? AND claim_token=?")
            .run(clock() + Math.min(60_000,1000 * 2 ** Math.min(claim.attempts,6)),message.slice(0,500),claim.event_id,claim.target,claim.claim_token);
        return { commits: [], updates: [], error: message };
    }
}

export function drainSharedProjections(db: BackendDatabase, ids?: number[], budget = 16, clock = Date.now) {
    const commits: CanvasCommit[] = [], updates: Change[] = [];
    let error: string | undefined;
    for (let n=0; n<budget; n++) {
        const claim = claimSharedProjection(db.db,clock(),ids);
        if (!claim) break;
        const result = runSharedProjectionClaim(db,claim,clock);
        commits.push(...result.commits); updates.push(...result.updates); error ||= result.error;
    }
    return { commits, updates, error };
}

/** Only the serving backend runs this worker. Opening the DB in a maintenance CLI or dry-run never drains work. */
export function startSharedProjectionWorker(db: BackendDatabase, notifyProduction: (update: Change) => void) {
    const tick = () => {
        try {
            const { commits,updates } = drainSharedProjections(db);
            for (const commit of commits) db.notifyCanvasCommit(commit);
            for (const update of updates) notifyProduction(update);
        } catch (error) { console.error("共享资产投影恢复失败",error); }
    };
    const first = setImmediate(tick); first.unref();
    const timer = setInterval(tick,1000); timer.unref();
    return () => { clearImmediate(first); clearInterval(timer); };
}
