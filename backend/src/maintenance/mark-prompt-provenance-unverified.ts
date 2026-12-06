/**
 * 提示词出处「未核对」标记（一次性维护脚本，按 episodeId 定点运行）。
 *
 * 背景：新版制作台不再编译，提示词正文写在画布段 `metadata.segments[].prompt`，
 * 出处哈希 `promptSourceHash` 只有在新写入时才会记。编译时代留下的老稿没有出处，
 * 后端无法判断「镜头改过之后这段提示词还对不对」，于是既不报过期也不提示核对。
 *
 * 本脚本把指定剧集画布上所有「有提示词但没有出处」的段标成 `promptSourceHash = "unverified"`，
 * 段状态据此显示「提示词出处未核对」，提醒用户重新撰写；重写提示词后自动恢复。
 *
 * 用法（在 backend/ 目录）：
 *   node --import tsx src/maintenance/mark-prompt-provenance-unverified.ts --episode-id <id>            # dry-run
 *   node --import tsx src/maintenance/mark-prompt-provenance-unverified.ts --episode-id <id> --apply    # 写入
 *
 * 写入链路：BackendDatabase.applyCanvasProjectOperations（update_h3_segment + 稳定 operationId），
 * 与画布正常编辑同一条事务/修订路径；写入前把画布快照存到 <DATA_DIR>/backups/prompt-provenance 便于回滚。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE, DATA_DIR } from "../config.js";
import { BackendDatabase } from "../db.js";
import { UNVERIFIED_PROMPT_SOURCE } from "../drama/segment-state.js";

type Options = { episodeId: string; apply: boolean; backupDir?: string };

export function parseArgs(argv: string[]): Options {
    const result: Options = { episodeId: "", apply: false };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--apply") { result.apply = true; continue; }
        if (arg === "--episode-id") { result.episodeId = String(argv[++index] || ""); continue; }
        if (arg === "--backup-dir") { result.backupDir = path.resolve(String(argv[++index] || "")); continue; }
    }
    if (!result.episodeId) throw new Error("必须指定 --episode-id");
    return result;
}

/** 找出画布上「有提示词、但没有出处」的段（编译时代老稿）。 */
export function segmentsMissingProvenance(project: { nodes?: unknown[] } | Record<string, any>): Array<{ nodeId: string; segmentId: string; title: string }> {
    const rows: Array<{ nodeId: string; segmentId: string; title: string }> = [];
    const nodes = (project as Record<string, any>)?.nodes;
    for (const node of Array.isArray(nodes) ? nodes as Array<Record<string, any>> : []) {
        const segments = Array.isArray(node?.metadata?.segments) ? node.metadata.segments as Array<Record<string, any>> : [];
        for (const segment of segments) {
            const prompt = typeof segment?.prompt === "string" ? segment.prompt.trim() : "";
            if (!prompt) continue;
            const provenance = typeof segment?.promptSourceHash === "string" ? segment.promptSourceHash.trim() : "";
            if (provenance) continue;
            rows.push({ nodeId: String(node.id || ""), segmentId: String(segment.id || ""), title: String(segment.title || segment.id || "") });
        }
    }
    return rows;
}

function backupProject(episodeId: string, project: unknown, backupDir: string): string {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(backupDir, `${episodeId}-${stamp}.canvas.json`);
    fs.writeFileSync(file, JSON.stringify(project, null, 2), "utf8");
    return file;
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    const db = new BackendDatabase(DB_FILE);
    const row = db.db.prepare("SELECT canvas_id FROM drama_episodes WHERE id = ?").get(options.episodeId) as { canvas_id?: string } | undefined;
    if (!row?.canvas_id) throw new Error(`剧集不存在或没有画布: ${options.episodeId}`);
    const canvasId = String(row.canvas_id);
    const project = db.getCanvasProject(canvasId);
    if (!project) throw new Error(`画布不存在: ${canvasId}`);
    const targets = segmentsMissingProvenance(project);
    console.log(`episode=${options.episodeId} canvas=${canvasId} revision=${project.revision}`);
    console.log(`待标记段=${targets.length}`);
    for (const target of targets) console.log(`  ${target.nodeId} / ${target.segmentId}  ${target.title}`);
    if (!targets.length) { console.log("没有需要标记的段（已有出处或没有提示词）。"); return; }
    if (!options.apply) { console.log("dry-run：加 --apply 才会写入。"); return; }

    const backupDir = options.backupDir || path.join(DATA_DIR, "backups", "prompt-provenance");
    const backupFile = backupProject(options.episodeId, project, backupDir);
    console.log(`已备份画布快照: ${backupFile}`);

    const byNode = new Map<string, string[]>();
    for (const target of targets) {
        const list = byNode.get(target.nodeId) || [];
        list.push(target.segmentId);
        byNode.set(target.nodeId, list);
    }
    const operations = [...byNode].flatMap(([nodeId, segmentIds]) => segmentIds.map(segmentId => ({
        type: "update_h3_segment",
        nodeId,
        segmentId,
        patch: { promptSourceHash: UNVERIFIED_PROMPT_SOURCE },
    } as Record<string, unknown>)));
    const operationId = `prompt-provenance-unverified:${options.episodeId}`;
    const result = db.applyCanvasProjectOperations(canvasId, Number(project.revision || 0), operations as never,
        { operationId, source: { clientId: "maintenance:prompt-provenance", kind: "task", label: "提示词出处核对标记" } as never });
    console.log(`已写入 ${operations.length} 段，画布 revision=${result.project.revision}（operationId=${operationId}）`);

    const after = db.getCanvasProject(canvasId);
    const remain = after ? segmentsMissingProvenance(after) : [];
    const marked = (Array.isArray(after?.nodes) ? after!.nodes as Array<Record<string, any>> : [])
        .flatMap(node => Array.isArray(node?.metadata?.segments) ? node.metadata.segments as Array<Record<string, any>> : [])
        .filter(segment => String(segment?.promptSourceHash || "") === UNVERIFIED_PROMPT_SOURCE).length;
    console.log(`复核：已标记 ${marked} 段，仍未标记 ${remain.length} 段`);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("mark-prompt-provenance-unverified.ts")) main();
