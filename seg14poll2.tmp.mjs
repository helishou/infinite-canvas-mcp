import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:/Users/wxy/.infinite-canvas/runtime.sqlite", { readOnly: true });
const deadline = Date.now() + 8.5 * 60 * 1000;
let last = "";
while (Date.now() < deadline) {
  const t = db.prepare("SELECT id, status, created_at, error FROM tasks WHERE segment_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1").get("clip-jae1nf174ei", "2026-12-24T08:21:37");
  const key = t ? `${t.id}|${t.status}` : "none";
  if (key !== last) { console.log(new Date().toISOString(), key, t?.error ?? ""); last = key; }
  if (t && (t.status === "succeeded" || t.status === "failed" || t.status === "cancelled")) { console.log("FINAL:", t.status, t.error ?? ""); break; }
  await new Promise((r) => setTimeout(r, 20000));
}
