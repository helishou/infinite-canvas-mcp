// Only current projection work; directory identity, content and production receipts have their own stores.
// The (short-lived) before image lets H3 preserve local overrides and mark existing output stale.
export const SHARED_PROJECTION_OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS shared_asset_projection_outbox (
  id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES canvas_projects(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL, asset_id TEXT NOT NULL, drama_id TEXT NOT NULL, kind TEXT NOT NULL,
  source_revision INTEGER NOT NULL, identity_revision INTEGER NOT NULL, previous_json TEXT NOT NULL,
  originating_project TEXT, UNIQUE(project_id,node_id,asset_id,source_revision)
);
CREATE TABLE IF NOT EXISTS shared_asset_projection_jobs (
  event_id INTEGER NOT NULL REFERENCES shared_asset_projection_outbox(id) ON DELETE CASCADE,
  target TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT, last_error TEXT, PRIMARY KEY(event_id,target)
);
CREATE INDEX IF NOT EXISTS shared_asset_projection_due ON shared_asset_projection_jobs(due,event_id);
CREATE TABLE IF NOT EXISTS shared_asset_projection_cursors (
  project_id TEXT NOT NULL REFERENCES canvas_projects(id) ON DELETE CASCADE, node_id TEXT NOT NULL,
  asset_id TEXT NOT NULL, target TEXT NOT NULL, identity_revision INTEGER NOT NULL, source_revision INTEGER NOT NULL,
  PRIMARY KEY(project_id,node_id,asset_id,target)
);`;
