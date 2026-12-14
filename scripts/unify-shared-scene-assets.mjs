import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DB = process.env.DB_FILE || path.join(process.env.USERPROFILE || "", ".infinite-canvas", "runtime.sqlite");
const backupDir = path.join(process.cwd(), "tmp", "backup");
fs.mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backup = path.join(backupDir, `runtime.${stamp}.sqlite`);
fs.copyFileSync(DB, backup);
console.log("backup:", backup);

const db = new DatabaseSync(DB);
db.exec("PRAGMA foreign_keys=OFF");

function text(v) { return String(v ?? "").trim(); }
function canonicalId(node) {
  const md = node.metadata || {};
  const explicit = text(md.sceneAssetId || md.sharedLibraryAssetId || md.productionAssetId || md.assetId || md.characterAssetId);
  if (explicit) return explicit;
  const id = text(node.id);
  return id.startsWith("library-") ? id.slice("library-".length) : id;
}
function parseJson(s) { try { return JSON.parse(s); } catch { return null; } }
function stringify(v) { return JSON.stringify(v); }

const dramas = db.prepare("SELECT folder_id, shared_asset_canvas_id FROM drama_projects").all();
let totalMerged = 0;
for (const drama of dramas) {
  const dramaId = drama.folder_id;
  const canvasId = drama.shared_asset_canvas_id;
  if (!canvasId) continue;
  const nodes = db.prepare("SELECT node_id, node_json FROM canvas_nodes WHERE project_id=?").all(canvasId)
    .map(r => ({ id: r.node_id, ...JSON.parse(r.node_json) }));
  const sceneNodes = nodes.filter(n => n.type === "scene" || (n.type === "image" && String(n.metadata?.productionAssetId || "").startsWith("AC-SCENE")));
  for (const node of sceneNodes) {
    const cid = canonicalId(node);
    const dupRows = db.prepare(`SELECT id, title, metadata_json, cover_url, data_json FROM assets WHERE drama_id=? AND kind='scene' AND json_extract(metadata_json, '$.sharedAssetSource.sourceNodeId')=?`)
      .all(dramaId, node.id);
    if (dupRows.length <= 1) continue;
    // ensure canonical row exists
    let canonicalRow = dupRows.find(r => r.id === cid);
    if (!canonicalRow) {
      // rename first duplicate to canonical if no conflict
      const first = dupRows[0];
      const conflict = db.prepare("SELECT 1 FROM assets WHERE id=?").get(cid);
      if (!conflict) {
        db.prepare("UPDATE assets SET id=? WHERE id=?").run(cid, first.id);
        canonicalRow = { ...first, id: cid };
        dupRows[0].id = cid;
      } else {
        canonicalRow = db.prepare("SELECT id, title, metadata_json, cover_url, data_json FROM assets WHERE id=?").get(cid);
      }
    }
    if (!canonicalRow) continue;
    // merge metadata from duplicates into canonical
    const canonicalMeta = parseJson(canonicalRow.metadata_json) || {};
    for (const r of dupRows) {
      if (r.id === canonicalRow.id) continue;
      const m = parseJson(r.metadata_json) || {};
      for (const [k, v] of Object.entries(m)) {
        if (canonicalMeta[k] === undefined || canonicalMeta[k] === null || canonicalMeta[k] === "") canonicalMeta[k] = v;
      }
      // merge cover_url/data_json if missing
    }
    db.prepare("UPDATE assets SET metadata_json=?, updated_at=? WHERE id=?")
      .run(JSON.stringify(canonicalMeta), new Date().toISOString(), canonicalRow.id);
    // update references in episode productions
    const dupIds = dupRows.map(r => r.id).filter(id => id !== canonicalRow.id);
    const eps = db.prepare("SELECT episode_id, draft_json, published_json FROM episode_productions WHERE episode_id IN (SELECT id FROM drama_episodes WHERE drama_id=?)").all(dramaId);
    for (const ep of eps) {
      let changed = false;
      for (const field of ["draft_json", "published_json"]) {
        if (!ep[field]) continue;
        let obj = parseJson(ep[field]);
        if (!obj) continue;
        const before = JSON.stringify(obj);
        // replace in asset_plan arrays
        const walk = (o) => {
          if (Array.isArray(o)) { o.forEach(walk); return; }
          if (o && typeof o === "object") {
            for (const k of Object.keys(o)) {
              if ((k === "id" || k === "asset_id" || k === "assetId") && typeof o[k] === "string" && dupIds.includes(o[k])) {
                o[k] = canonicalRow.id; changed = true;
              }
              // assets map keys
              if (k === "assets" && o[k] && typeof o[k] === "object" && !Array.isArray(o[k])) {
                for (const dup of dupIds) {
                  if (Object.prototype.hasOwnProperty.call(o[k], dup)) {
                    o[k][canonicalRow.id] = o[k][canonicalRow.id] || o[k][dup];
                    delete o[k][dup];
                    changed = true;
                  }
                }
              }
              walk(o[k]);
            }
          }
        };
        walk(obj);
        const after = JSON.stringify(obj);
        if (after !== before) {
          db.prepare(`UPDATE episode_productions SET ${field}=? WHERE episode_id=?`).run(after, ep.episode_id);
        }
      }
    }
    // update drama_asset_versions
    for (const dup of dupIds) {
      db.prepare("UPDATE drama_asset_versions SET asset_id=? WHERE drama_id=? AND asset_id=?").run(canonicalRow.id, dramaId, dup);
    }
    // delete duplicate rows
    for (const dup of dupIds) {
      db.prepare("DELETE FROM assets WHERE id=?").run(dup);
    }
    totalMerged += dupIds.length;
    console.log(`drama ${dramaId} node ${node.id}: merged ${dupIds.length} duplicates -> ${canonicalRow.id}`);
  }
}
db.close();
console.log("total merged duplicate rows:", totalMerged);
console.log("backup kept at:", backup);
