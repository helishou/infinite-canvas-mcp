import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:/Users/wxy/.infinite-canvas/runtime.sqlite", { readOnly: true });
const since = "2026-12-24T08:27:30";
const ids = ["clip-jae1nf174ei", "SEG_9a22c76e4c1f2b10c339", "clip-798f948b4bbe3b6a54c68140", "clip-bd1378d8f56f1ec87d73fb4d"];
const deadline = Date.now() + 8.5 * 60 * 1000;
const seen = new Map();
while (Date.now() < deadline) {
  let done = true;
  for (const id of ids) {
    const t = db.prepare("SELECT id, status, error FROM tasks WHERE segment_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1").get(id, since);
    const key = `${id}:${t?.id ?? "-"}`;
    if (t && seen.get(id) !== key) { console.log(new Date().toISOString(), id, "->", t.id, t.status); seen.set(id, key); }
    if (t && (t.status === "succeeded" || t.status === "failed" || t.status === "cancelled")) continue;
    done = false;
  }
  if (done) { console.log("BOTH TERMINAL"); break; }
  await new Promise((r) => setTimeout(r, 20000));
}
for (const id of ids) {
  const t = db.prepare("SELECT id, status, error FROM tasks WHERE segment_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1").get(id, since);
  if (t) console.log(id, t.id, t.status, t.error ?? "");
}
