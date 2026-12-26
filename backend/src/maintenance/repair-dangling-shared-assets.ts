import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { decodeStoredJson } from "../json-storage.js";
import { readOrderedNodes, readProjectHeader } from "../stores/canvas-project-storage.js";

type Row = Record<string, unknown>;
type Diagnostic = {
    id: string; kind: string; title: string;
    sourceProjectId?: string; sourceNodeId?: string;
    status: "valid" | "dangling" | "unresolved" | "stale_missing_flag";
    reason?: string; legacyMissingFlag: boolean;
};
/**
 * A missing source does NOT establish that its directory row is disposable.
 * Frozen tasks, published versions, archived consumers and legacy addresses may
 * depend on it even when no current canvas is linked. This diagnostic never
 * attempts to prove absence of references, mark metadata, or delete rows.
 */
export function auditDanglingSharedAssets(db: DatabaseSync) {
    const group: Diagnostic[] = [];
    const sources = new Map<string, { nodeIds: Set<string>; error?: string; exists: boolean }>();
    const getProject = (id: string) => {
        if (!sources.has(id)) {
            try {
                const header = readProjectHeader(db, id);
                sources.set(id, { exists: Boolean(header), nodeIds: new Set(header ? readOrderedNodes(db, id).map(n => String(n.id)) : []) });
            } catch { sources.set(id, { exists: true, nodeIds: new Set(), error: "source_project_storage_unrecognized" }); }
        }
        return sources.get(id)!;
    };
    for(const r of db.prepare("SELECT id,kind,title,metadata_json,drama_id FROM assets ORDER BY id").iterate() as Iterable<Row>) {
        let meta: Row;
        const entry: Diagnostic = { id:String(r.id),kind:String(r.kind),title:String(r.title),status:"unresolved",legacyMissingFlag:false };
        try { meta=decodeStoredJson<Row>(r.metadata_json); }
        catch { group.push({...entry,reason:"asset_metadata_unrecognized"});continue; }
        if(!meta || typeof meta!=="object"||Array.isArray(meta)) {group.push({...entry,reason:"asset_metadata_unrecognized"});continue;}
        if(!Object.hasOwn(meta,"sharedAssetSource"))continue;
        entry.legacyMissingFlag=meta.sharedAssetMissing===true;
        const s=meta.sharedAssetSource;
        if(!s||typeof s!=="object"||Array.isArray(s)) { group.push({...entry,reason:"source_address_unrecognized"});continue; }
        const src=s as Row, project=src.sourceProjectId, node=src.sourceNodeId;
        if(typeof project!=="string"||!project||typeof node!=="string"||!node||typeof src.dramaId!=="string"||!src.dramaId||typeof src.assetId!=="string"||!src.assetId) {
            group.push({...entry,reason:"source_address_incomplete"});continue;
        }
        entry.sourceProjectId=project;entry.sourceNodeId=node;
        const owner = db.prepare("SELECT folder_id FROM drama_projects WHERE shared_asset_canvas_id=?").all(project);
        if (src.dramaId!==r.drama_id || (owner.length && (owner.length!==1 || owner[0].folder_id!==src.dramaId))) {
            group.push({...entry,reason:"source_owner_conflict"});continue;
        }
        const actual=getProject(project);
        if(actual.error){group.push({...entry,reason:actual.error});continue;}
        if(!actual.exists){group.push({...entry,status:"dangling",reason:"source_project_missing"});continue;}
        if(!owner.length && !db.prepare("SELECT folder_id FROM drama_projects WHERE folder_id=? AND shared_asset_canvas_id=?").get(src.dramaId,project)){
            group.push({...entry,reason:"source_owner_unverified"});continue;
        }
        if(!actual.nodeIds.has(node)){group.push({...entry,status:"dangling",reason:"source_node_missing"});continue;}
        group.push({...entry,status:entry.legacyMissingFlag?"stale_missing_flag":"valid"});
    }
    const summary = { total:group.length, valid:group.filter(r=>r.status==="valid").length, dangling:group.filter(r=>r.status==="dangling").length,
        unresolved:group.filter(r=>r.status==="unresolved").length, staleMissingFlag:group.filter(r=>r.status==="stale_missing_flag").length, purged:0 };
    return {ok:true,dryRun:true,applied:false,summary,entries:group,
        next:"Use pnpm shared-identity:audit / plan; only explicitly prepared, verified rehearsal copies support apply. Preserve all legacy rows and historical addresses."};
}
export async function cli(argv: string[]) {
    // Retire both historic mutating flags before resolving or opening a database.
    const {values} = parseArgs({args:argv,strict:true,options:{db:{type:"string"},apply:{type:"boolean"},purge:{type:"boolean"}}});
    if(values.apply||values.purge)throw new Error("Unsafe legacy --apply/--purge is retired. No records were changed; use read-only diagnosis, then shared-identity:plan and guarded copy rehearsal.");
    const dbPath=values.db|| (await import("../config.js")).DB_FILE;
    const db=new DatabaseSync(dbPath,{readOnly:true});
    try {
        db.exec("PRAGMA query_only=ON;BEGIN");
        try {const result=auditDanglingSharedAssets(db);db.exec("COMMIT");return result;}
        catch(e){db.exec("ROLLBACK");throw e;}
    }finally{db.close();}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1])) {
    cli(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
        console.error(error instanceof Error?error.message:String(error));process.exitCode=1;
    });
}
