import type { DirectorProduction, ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import type { BackendDatabase } from "../../db.js";
import type { EditContext } from "./contract.js";
import { record } from "./contract.js";

const collections: Readonly<Record<string, string>> = {
    scene: "script_scenes", environment: "scene_registry", character: "character_registry",
    asset: "asset_plan", asset_card: "asset_cards", shot: "shots", segment: "segments", subject: "subject_registry",
};

type Source = DirectorProduction["source"];
type Entity = { type: string; id: string };
type Snapshot = Entity & { value: Record<string, unknown> };
type HistoryEvent = { generation: number; state: "alive" | "deleted"; snapshot_json: string | null };
type RevisionPair = { baseRevision: number; currentRevision: number };

function entityId(item: Record<string, unknown>) {
    return String(item.id || item.scene_id || item.asset_id || "");
}

function snapshots(source?: Source) {
    const entries = new Map<string, Snapshot>();
    if (source) for (const [type, collection] of Object.entries(collections)) {
        const items = source[collection];
        if (!Array.isArray(items)) continue;
        for (const item of items) {
            const value = record(item), id = entityId(value);
            if (id) entries.set(`${type}\0${id}`, { type, id, value });
        }
    }
    return entries;
}

function deletion(op: ProductionOperation): Entity | undefined {
    switch (op.type) {
        case "delete_director_asset":
        case "remove_shared_director_asset": return { type: "asset", id: op.id };
        case "delete_director_clip": return { type: "segment", id: op.segmentId };
        case "archive_director_scene": return { type: "scene", id: op.sceneId };
        case "edit_director_shot": return op.action === "delete" && op.shotId ? { type: "shot", id: op.shotId } : undefined;
    }
}

function unavailable(entity: Entity, currentRevision: number, message: string): never {
    throw Object.assign(new Error(`BASE_HISTORY_UNAVAILABLE: ${entity.type} ${entity.id} ${message}`),
        { code: "BASE_HISTORY_UNAVAILABLE", conflictTargets: [`${entity.type}:${entity.id}`], currentRevision });
}

/**
 * A transaction-local view of creation/deletion generations. No nested transaction or
 * independent commit: preview writes roll back with canvas and production changes.
 */
export class SourceHistory {
    constructor(private readonly db: BackendDatabase["db"], private readonly owner: EditContext["owner"]) {}

    private floor() {
        const row = this.db.prepare("SELECT revision FROM production_source_lifecycle_floors WHERE owner_kind=? AND owner_id=?")
            .get(this.owner.kind, this.owner.id);
        return row ? Number(row.revision) : undefined;
    }

    ensureBaseline(revision: number, source?: Source) {
        if (this.floor() !== undefined) return;
        this.db.prepare("INSERT INTO production_source_lifecycle_floors(owner_kind,owner_id,revision) VALUES(?,?,?)")
            .run(this.owner.kind, this.owner.id, revision);
        const insert = this.db.prepare(`INSERT OR IGNORE INTO production_source_lifecycle_events
            (owner_kind,owner_id,entity_type,entity_id,revision,generation,state,snapshot_json,operation_id,created_at)
            VALUES(?,?,?,?,?,1,'alive',?,'baseline',?)`);
        for (const { type, id, value } of snapshots(source).values()) {
            insert.run(this.owner.kind, this.owner.id, type, id, revision, JSON.stringify(value), new Date().toISOString());
        }
    }

    private event(entity: Entity, atRevision?: number) {
        const params = [this.owner.kind, this.owner.id, entity.type, entity.id];
        const select = `SELECT generation,state,snapshot_json FROM production_source_lifecycle_events
            WHERE owner_kind=? AND owner_id=? AND entity_type=? AND entity_id=?`;
        const row = atRevision === undefined
            ? this.db.prepare(`${select} ORDER BY revision DESC LIMIT 1`).get(...params)
            : this.db.prepare(`${select} AND revision<=? ORDER BY revision DESC LIMIT 1`).get(...params, atRevision);
        return row as HistoryEvent | undefined;
    }

    /** A delayed delete may never delete an entity recreated under the same ID. */
    skipStaleDelete(op: ProductionOperation, { baseRevision, currentRevision }: RevisionPair) {
        if (baseRevision >= currentRevision) return false;
        const entity = deletion(op);
        if (!entity?.id) return false;
        const floor = this.floor(), base = this.event(entity, baseRevision);
        if (floor === undefined || baseRevision < floor || !base) unavailable(entity, currentRevision, "的生命周期历史不足，删除草稿已保留");
        const latest = this.event(entity);
        return base.state === "deleted" || !latest || latest.state === "deleted" || latest.generation !== base.generation;
    }

    /** A live ID can be a replacement. Check the incarnation even when no restoration is needed. */
    restoreMissing(director: Pick<DirectorProduction, "source">, entity: Entity, { baseRevision, currentRevision }: RevisionPair) {
        const collection = collections[entity.type];
        if (!collection) return;
        const source = director.source;
        const items = Array.isArray(source[collection]) ? source[collection] as Array<Record<string, unknown>> : [];
        const floor = this.floor(), base = this.event(entity, baseRevision);
        const latest = this.event(entity);
        if (floor === undefined || baseRevision < floor || base?.state !== "alive" ||
            latest?.generation !== base.generation) {
            unavailable(entity, currentRevision, "已被替换或无法核对原对象，请重新读取后核对修改");
        }
        // An earlier operation in this batch may already have restored the same generation.
        if (items.some(item => entityId(item) === entity.id)) return;
        if (!latest.snapshot_json) {
            unavailable(entity, currentRevision, "已删除，且请求基线无法恢复；本地草稿已保留");
        }
        items.push(JSON.parse(latest.snapshot_json));
        source[collection] = items;
    }

    recordChanges(before: Source | undefined, after: Source | undefined, revision: number, operationId: string) {
        const previous = snapshots(before), next = snapshots(after);
        for (const key of new Set([...previous.keys(), ...next.keys()])) {
            const oldItem = previous.get(key), newItem = next.get(key);
            if (oldItem && newItem) continue;
            const item = newItem ?? oldItem!;
            const latest = this.event(item);
            const generation = newItem && latest?.state === "deleted" ? latest.generation + 1 : latest?.generation || 1;
            this.db.prepare(`INSERT INTO production_source_lifecycle_events
                (owner_kind,owner_id,entity_type,entity_id,revision,generation,state,snapshot_json,operation_id,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?)`).run(this.owner.kind, this.owner.id, item.type, item.id, revision, generation,
                    newItem ? "alive" : "deleted", JSON.stringify(item.value), operationId, new Date().toISOString());
        }
    }
}
