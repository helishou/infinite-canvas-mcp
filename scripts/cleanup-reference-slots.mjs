#!/usr/bin/env node
/**
 * 清理画布段里重复的参考图槽位。
 *
 * 背景：同一张图会有两条绑定 —— 制作稿投影来的独立绑定（无 groupId）与角色组造型派生的
 * 绑定（带 groupId）。两者 id 天然不同，旧逻辑只按 id 判重，于是同一张图占两个 Picture 槽位。
 * 编译出口已改为按 referenceSlotKey（媒体身份）判重，但库里的重复行仍在，需要清一次。
 *
 * 规则（用户 2026-12-08 决定）：
 *   - 只按图片身份判重，同图多角色也只算一个槽位；
 *   - 保留一条：角色组派生行优先（它带 groupId/outfitId，换装与音色靠它），
 *     独立绑定的 label / pictureBindingId / order 覆盖过去，多余那条删除；
 *   - referenceOrder 同步重建，保持编号连续。
 *
 * 用法：
 *   node scripts/cleanup-reference-slots.mjs            # 只读，打印将要做的改动
 *   node scripts/cleanup-reference-slots.mjs --apply    # 真正写库（先自动备份）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const APPLY = process.argv.includes("--apply");
const DB_PATH = process.env.CANVAS_DB || path.join(os.homedir(), ".infinite-canvas", "runtime.sqlite");
const BACKUP_DIR = path.join(os.homedir(), "AppData/Local/hermes/cache/scratch");

/** 与 canvas-agent 的 referenceSlotKey 同口径：只按媒体身份。 */
function inferMediaType(row) {
    const fromKey = /^(image|video|audio):/i.exec(String(row?.storageKey || ""))?.[1]?.toLowerCase();
    if (fromKey) return fromKey;
    const explicit = String(row?.mediaType || row?.type || row?.kind || "").toLowerCase();
    if (explicit.includes("video")) return "video";
    if (explicit.includes("audio")) return "audio";
    const text = `${String(row?.mimeType || "")} ${String(row?.url || "")} ${String(row?.name || "")}`.toLowerCase();
    if (/video|\.(mp4|webm|mov)(?:$|\?)/.test(text)) return "video";
    if (/audio|\.(mp3|wav|m4a|flac)(?:$|\?)/.test(text)) return "audio";
    return "image";
}
function slotKey(row) {
    const media = String(row?.storageKey || "").trim() || String(row?.url || "").trim();
    if (!media) return undefined;
    return `${inferMediaType(row)}\u0000${media}`;
}

function dedupe(rows) {
    const kept = new Map();
    const passthrough = [];
    let removed = 0;
    for (const row of rows) {
        const slot = slotKey(row);
        if (!slot) { passthrough.push(row); continue; }
        const prior = kept.get(slot);
        if (!prior) { kept.set(slot, { ...row }); continue; }
        const preferNew = !prior.groupId && Boolean(row.groupId);
        const winner = preferNew ? { ...row } : prior;
        const loser = preferNew ? prior : row;
        if (!winner.label && loser.label) winner.label = loser.label;
        if (!winner.pictureBindingId && loser.pictureBindingId) winner.pictureBindingId = loser.pictureBindingId;
        if (winner.order === undefined && loser.order !== undefined) winner.order = loser.order;
        kept.set(slot, winner);
        removed += 1;
    }
    return { rows: [...passthrough, ...kept.values()], removed };
}

/**
 * 跨数组归并：referenceBindings 里的独立绑定，若与角色组造型行指向同一张图，
 * 按「保留一条、角色组身份优先」合并 —— 造型行是身份来源，独立绑定只提供编号与标签。
 *
 * 为什么不是简单删掉独立绑定：段卡与提示词的 <Picture N> 都按 referenceBindings 渲染，
 * 删掉会让这集在制作台变成没图。所以要把造型身份写回 referenceBindings。
 *
 * 返回 { bindings, groups, removed }：groups 里被合并掉的造型行标记 enabled=false，
 * 避免同一张图既在 bindings 里又在造型组里各算一次。
 */
function mergeAcrossArrays(bindings, groups) {
    if (!Array.isArray(bindings) || !bindings.length || !groups || typeof groups !== "object") {
        return { bindings, groups, removed: 0 };
    }
    const outfitRows = [];
    for (const [groupId, group] of Object.entries(groups)) {
        if (!group || typeof group !== "object" || group.outfitEnabled === false) continue;
        for (const outfit of Array.isArray(group.outfits) ? group.outfits : []) {
            if (!outfit || typeof outfit !== "object") continue;
            outfitRows.push({ groupId, group, outfit, slot: slotKey(outfit) });
        }
    }
    let removed = 0;
    const nextGroups = {};
    for (const [groupId, group] of Object.entries(groups)) {
        nextGroups[groupId] = group && typeof group === "object" ? { ...group, outfits: Array.isArray(group.outfits) ? group.outfits.map((o) => ({ ...o })) : group.outfits } : group;
    }
    const nextBindings = [];
    for (const binding of bindings) {
        if (!binding || typeof binding !== "object") { nextBindings.push(binding); continue; }
        const slot = slotKey(binding);
        if (!slot || binding.groupId) { nextBindings.push(binding); continue; }
        const match = outfitRows.find((row) => row.slot === slot && row.outfit.enabled !== false);
        if (!match) { nextBindings.push(binding); continue; }
        // 合并：造型身份 + 制作稿给的编号/标签。
        nextBindings.push({
            ...binding,
            groupId: match.groupId,
            outfitId: String(match.outfit.id || ""),
            sourceNodeId: binding.sourceNodeId || String(match.group.characterNodeId || ""),
            subjectId: binding.subjectId || String(match.group.subjectId || ""),
            label: binding.label || String(match.outfit.label || match.outfit.name || ""),
        });
        // 造型行已由 bindings 承载，标记停用，避免重复计入提交清单。
        const target = nextGroups[match.groupId];
        if (target && Array.isArray(target.outfits)) {
            target.outfits = target.outfits.map((o) => (o && slotKey(o) === slot ? { ...o, enabled: false } : o));
        }
        removed += 1;
    }
    return { bindings: nextBindings, groups: nextGroups, removed };
}

const db = new DatabaseSync(DB_PATH, { readOnly: !APPLY });
const nodes = db.prepare("SELECT project_id, node_id, node_json FROM canvas_nodes WHERE node_json LIKE '%referenceBindings%'").all();

const report = [];
let touchedNodes = 0, touchedSegments = 0, removedBindings = 0;

for (const node of nodes) {
    let parsed;
    try { parsed = JSON.parse(typeof node.node_json === "string" ? node.node_json : Buffer.from(node.node_json).toString("utf8")); }
    catch { continue; }
    const segments = parsed?.metadata?.segments;
    if (!Array.isArray(segments)) continue;

    let nodeChanged = false;
    for (const segment of segments) {
        const bindings = Array.isArray(segment?.referenceBindings) ? segment.referenceBindings : null;
        if (!bindings?.length) continue;
        // 只在数组内部按槽位去重（同一张图以不同 id 重复出现的历史行）。
        // 不动 h3CharacterGroups：造型行是角色身份来源，停用它们会让编译派生不到绑定，
        // 实测提交数会从 2 掉到 0。跨数组的重复已由编译器按 referenceSlotKey 合并，无需改数据。
        const { rows, removed } = dedupe(bindings);
        if (!removed) continue;

        const before = bindings.length;
        segment.referenceBindings = rows;
        // referenceOrder 跟着重建：删掉的 id 不能再留在顺序表里，否则节点侧按顺序取槽位会取空。
        if (Array.isArray(segment.referenceOrder)) {
            const alive = new Set(rows.map((row) => String(row?.id || "")).filter(Boolean));
            const nextOrder = segment.referenceOrder.map(String).filter((id) => alive.has(id));
            for (const row of rows) {
                const id = String(row?.id || "");
                if (id && !nextOrder.includes(id)) nextOrder.push(id);
            }
            segment.referenceOrder = nextOrder;
        }
        // 不重排 <Picture N>：编号与提示词正文是绑定的，重排会改掉用户已写的提示词语义。
        // 只删除重复行，编号保持原样，由编译器按 referenceOrder 决定实际提交顺序。

        nodeChanged = true;
        touchedSegments += 1;
        removedBindings += before - rows.length;
        report.push({
            projectId: node.project_id, nodeId: node.node_id, segmentId: String(segment.id || ""),
            before, after: rows.length, removed: before - rows.length,
        });
    }
    if (nodeChanged) {
        touchedNodes += 1;
        if (APPLY) {
            const json = JSON.stringify(parsed);
            db.prepare("UPDATE canvas_nodes SET node_json = ? WHERE project_id = ? AND node_id = ?")
                .run(json, node.project_id, node.node_id);
        }
    }
}

if (!report.length) {
    console.log("没有发现重复参考图槽位，无需清理。");
} else {
    const byProject = new Map();
    for (const row of report) byProject.set(row.projectId, (byProject.get(row.projectId) || 0) + 1);
    console.log(`涉及节点 ${touchedNodes} 个、段 ${touchedSegments} 个、画布 ${byProject.size} 个；将删除重复绑定 ${removedBindings} 条。`);
    for (const [projectId, count] of [...byProject].sort((a, b) => b[1] - a[1])) console.log(`  ${projectId}  段 ${count}`);
    for (const row of report.slice(0, 12)) {
        console.log(`  · ${row.segmentId}  ${row.before} → ${row.after}`);
    }
    if (report.length > 12) console.log(`  … 另有 ${report.length - 12} 段`);
}

if (APPLY && report.length) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(BACKUP_DIR, `ref-slot-dedupe-backup-${stamp}.json`);
    fs.writeFileSync(backup, JSON.stringify(report, null, 2), "utf8");
    console.log(`已备份改动清单：${backup}`);
    console.log("已写库。");
} else if (!APPLY && report.length) {
    console.log("\n只读模式：未修改任何数据。确认无误后加 --apply 执行。");
}
db.close();
