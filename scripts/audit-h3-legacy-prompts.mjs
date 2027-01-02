/**
 * 只读扫描 H3 存量正文中的旧编译器特征串，输出差异报告，不修改任何用户数据。
 * 用法：node scripts/audit-h3-legacy-prompts.mjs --db <sqlite 绝对路径> [--json <报告路径>]
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const dbPath = args[args.indexOf("--db") + 1];
const jsonPath = args.includes("--json") ? args[args.indexOf("--json") + 1] : "";
if (!dbPath || dbPath.startsWith("--")) {
    console.error("用法：node scripts/audit-h3-legacy-prompts.mjs --db <sqlite 绝对路径> [--json <报告路径>]");
    process.exit(2);
}

const FEATURES = [
    ["outfit-from", /wears the outfit from/],
    ["authored-outfit", /Authored outfit description/],
    ["exact-outfit-reference", /This is the exact outfit reference/],
    ["tail-frame-state", /Start this segment from the physical state/],
    ["quick-storyboard", /Quick storyboard order/],
    ["shot-entry-keyframes", /Storyboard images establish shot-entry keyframes/],
    ["scene-palette", /【场景色彩：/],
    ["no-caption-tail", /画面不要额外字幕/],
    ["generated-legend", /^参考图对应：/m],
    ["composite-sheet", /A single submitted image is a composite storyboard sheet/],
];

const db = new DatabaseSync(dbPath, { readOnly: true });
const findings = [];
let scanned = 0;

const inspect = (projectId, nodeId, segmentId, prompt, source) => {
    if (typeof prompt !== "string" || !prompt.trim()) return;
    scanned++;
    const hits = FEATURES.filter(([, re]) => re.test(prompt)).map(([name]) => name);
    if (!hits.length) return;
    findings.push({
        projectId, nodeId, segmentId, source, hits,
        hasDialogue: /<d>\[[^\]]*\][\s\S]*?<\/d>/.test(prompt),
        authoringSignal: /(?:^|\n)\s*(?:subject_definitions|summary|detailed_description)\s*:/.test(prompt) ? "h3-six-section" : "legacy-free-form",
        chars: Array.from(prompt).length,
    });
};

try {
    const nodes = db.prepare("SELECT project_id, node_id, node_json FROM canvas_nodes WHERE node_json LIKE '%segments%'").all();
    for (const row of nodes) {
        let node;
        try { node = JSON.parse(String(row.node_json || "{}")); } catch { continue; }
        const segments = node?.metadata?.segments;
        if (!Array.isArray(segments)) continue;
        for (const segment of segments) {
            if (segment && typeof segment === "object") inspect(row.project_id, row.node_id, String(segment.id || ""), segment.prompt, "canvas_nodes");
        }
    }
    const projects = db.prepare("SELECT id, data_json FROM canvas_projects WHERE data_json LIKE '%segments%'").all();
    for (const row of projects) {
        let project;
        try { project = JSON.parse(String(row.data_json || "{}")); } catch { continue; }
        for (const node of Array.isArray(project.nodes) ? project.nodes : []) {
            const segments = node?.metadata?.segments;
            if (!Array.isArray(segments)) continue;
            for (const segment of segments) {
                if (segment && typeof segment === "object") inspect(row.id, String(node.id || ""), String(segment.id || ""), segment.prompt, "canvas_projects");
            }
        }
    }
} finally {
    db.close();
}

// 同一个 Clip 可能同时出现在 data_json 和 node_json，按 project/node/segment 去重。
const unique = new Map();
for (const item of findings) unique.set(`${item.projectId}|${item.nodeId}|${item.segmentId}`, item);
const report = {
    readOnly: true,
    scannedPrompts: scanned,
    matchedClips: unique.size,
    byFeature: Object.fromEntries(FEATURES.map(([name]) => [name, [...unique.values()].filter(item => item.hits.includes(name)).length])),
    findings: [...unique.values()],
};
const text = JSON.stringify(report, null, 2);
if (jsonPath) writeFileSync(jsonPath, text + "\n", "utf8");
else console.log(text);
