/**
 * Legacy scene catalog unifier is now a read-only diagnostic. The old script
 * renamed directory IDs, replaced arbitrary nested ids (including published
 * snapshots), rewrote media version history, and deleted catalog rows. Neither
 * a node prefix nor a duplicated directory address can authorize such writes.
 */
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";

try {
  const { values } = parseArgs({ strict: true, options:{db:{type:"string"},apply:{type:"boolean"},purge:{type:"boolean"}} });
  if(values.apply||values.purge) throw Error("Legacy scene unification is read-only. Use shared-identity:plan and guarded copy rehearsal; historical records are retained.");
  const file = values.db || process.env.DB_FILE;
  if(!file)throw Error("Specify --db <path> (or DB_FILE) for read-only scene catalog diagnosis.");
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    db.exec("PRAGMA query_only=ON;BEGIN");
    const buckets = new Map(), unresolved = [];
    const address = new Map();
    for(const row of db.prepare("SELECT folder_id,shared_asset_canvas_id FROM drama_projects WHERE shared_asset_canvas_id IS NOT NULL ORDER BY folder_id").iterate()) {
      const id=row.shared_asset_canvas_id;
      if(!address.has(id))address.set(id,[]);
      address.get(id).push(row.folder_id);
    }
    for(const row of db.prepare("SELECT id,drama_id,metadata_json FROM assets WHERE kind='scene' ORDER BY id").iterate()) {
      let s;
      try{const metadata=JSON.parse(row.metadata_json);if(!metadata||typeof metadata!=="object"||Array.isArray(metadata))throw Error();s=metadata.sharedAssetSource;}
      catch{unresolved.push({id:row.id,reason:"metadata_unrecognized"});continue;}
      if(s===undefined)continue;
      if(!s||typeof s.sourceNodeId!=="string"||!s.sourceNodeId||!s.sourceProjectId||!s.dramaId||!s.assetId||
         row.drama_id!==s.dramaId||address.get(s.sourceProjectId)?.length!==1||address.get(s.sourceProjectId)[0]!==s.dramaId) {
        unresolved.push({id:row.id,reason:"source_address_unverified"});continue;
      }
      const n=db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get(s.sourceProjectId,s.sourceNodeId);
      let node;
      try{node=JSON.parse(n?.node_json);}catch{unresolved.push({id:row.id,reason:"source_node_missing_or_unrecognized"});continue;}
      if(node?.id!==s.sourceNodeId||node.type!=="scene"){unresolved.push({id:row.id,reason:"source_node_type_unverified"});continue;}
      const key=JSON.stringify([s.dramaId,s.sourceProjectId,s.sourceNodeId]);
      if(!buckets.has(key))buckets.set(key,{dramaId:s.dramaId,projectId:s.sourceProjectId,nodeId:s.sourceNodeId,records:[]});
      buckets.get(key).records.push({directoryId:row.id,declaredAssetId:s.assetId});
    }
    const duplicates=[...buckets.values()].filter(g=>g.records.length>1);
    db.exec("COMMIT");
    console.log(JSON.stringify({ok:true,dryRun:true,applied:false,duplicates,unresolved,
      merged:0,next:"Inspect shared-identity:audit/plan for actual ownership, media evidence, and active/frozen references. Never rename or delete these addresses in place."},null,2));
  }finally{db.close();}
}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
