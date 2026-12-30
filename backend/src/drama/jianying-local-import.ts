/**
 * 一键导入剪映：把导出计划直接写进本机剪映草稿目录，并登记到剪映草稿索引 root_meta_info.json。
 *
 * ZIP 导出只生成压缩包、不碰电脑文件（适合转交给别的机器）；一键导入是「Backend 与剪映在同一台
 * 电脑」时的主路径：草稿文件 + materials + 封面直接落到 <剪映草稿目录>/<草稿名>，再把条目写进
 * root_meta_info.json，重新打开剪映就能在本地草稿列表里看到，不再让用户下载 ZIP 再手动解压、
 * 挪文件夹、补登记。
 *
 * 落盘策略：先在临时目录拼出完整草稿（逐段校验素材字节数），再换入草稿目录；同名旧草稿先移到
 * 备份目录，登记索引失败时回滚，不把半成品草稿留在剪映草稿目录里。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import os from "node:os";
import path from "node:path";

import { mediaToolPath } from "../engine-contract/media-tools.js";
import { DRAFT_ROOT_PLACEHOLDER, JIANYING_MATERIALS_DIR, type JianyingExportPlan } from "./jianying-export.js";

const INDEX_FILE = "root_meta_info.json";
const COVER_FILE = "draft_cover.jpg";
/** 只服务于「下载 ZIP 后手动解压」的文件，直接落盘时不需要。 */
const ZIP_ONLY_FILES = new Set(["apply-draft-root.mjs", "导入说明.txt"]);

export class JianyingLocalImportError extends Error {
    constructor(message: string, readonly code: string, readonly details: Record<string, unknown> = {}) {
        super(message);
        this.name = "JianyingLocalImportError";
    }
}

export type JianyingLocalImportOptions = {
    /** 同名旧草稿与 root_meta_info.json 的备份目录；不传就放系统临时目录。 */
    backupRoot?: string;
    /** 是否尝试生成草稿封面（draft_cover.jpg）；默认 true，ffmpeg 不可用时静默跳过。 */
    cover?: boolean;
    /** 测试注入口：替换封面生成实现。 */
    renderCover?: (videoPath: string, destPath: string) => boolean;
    now?: Date;
};

export type JianyingLocalImportResult = {
    name: string;
    folder: string;
    draftId: string;
    clips: number;
    captions: number;
    durationUs: number;
    mediaBytes: number;
    cover: boolean;
    registered: boolean;
    replacedExisting: boolean;
    backupFolder?: string;
    warnings: string[];
};

/** 路径比较键：剪映自己写正斜杠、外部导入写反斜杠，统一后再比。 */
function pathKey(value: unknown) {
    return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function moveDirectory(from: string, to: string) {
    try {
        fs.renameSync(from, to);
        return;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    }
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
}

function localImportError(error: unknown, action: string): JianyingLocalImportError {
    if (error instanceof JianyingLocalImportError) return error;
    const err = error as NodeJS.ErrnoException;
    const code = String(err?.code || "");
    if (["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code)) {
        return new JianyingLocalImportError(
            `${action}失败：剪映可能正在运行并占用了草稿文件（${code}）。请先关闭剪映再重试`,
            "JIANYING_LOCAL_BUSY", { cause: err?.message || String(error) });
    }
    return new JianyingLocalImportError(`${action}失败：${err?.message || String(error)}`, "JIANYING_LOCAL_WRITE_FAILED");
}

/** 用 ffmpeg 取第一段视频首帧当草稿封面（宽 480、等比）；失败返回 false，不阻断导入。 */
export function makeJianyingDraftCover(videoPath: string, destPath: string, timeoutMs = 20_000): boolean {
    try {
        const result = spawnSync(mediaToolPath("ffmpeg"), [
            "-y", "-v", "error", "-ss", "0", "-i", videoPath, "-frames:v", "1",
            "-vf", "scale=480:-2", "-q:v", "4", destPath,
        ], { timeout: timeoutMs, windowsHide: true, stdio: "ignore" });
        return result.status === 0 && fs.existsSync(destPath) && fs.statSync(destPath).size > 0;
    } catch {
        return false;
    }
}

/**
 * 把一份导出计划直接导入本机剪映草稿目录。
 * 调用方（EpisodeProductionService.importJianyingDraftLocal）已完成预检、revision 复核与放行判定。
 */
export function importJianyingDraftLocal(plan: JianyingExportPlan, options: JianyingLocalImportOptions = {}): JianyingLocalImportResult {
    const root = String(plan.draft.root || "");
    if (!root || root === DRAFT_ROOT_PLACEHOLDER) {
        throw new JianyingLocalImportError("请先填写本机剪映草稿目录，再一键导入", "JIANYING_LOCAL_ROOT_REQUIRED");
    }

    const rootStat = (() => { try { return fs.statSync(root); } catch { return null; } })();
    if (!rootStat?.isDirectory()) {
        throw new JianyingLocalImportError(
            `找不到剪映草稿目录：${root}。请确认路径填写正确，并且 Backend 运行在装有剪映专业版的这台电脑上`,
            "JIANYING_LOCAL_ROOT_MISSING");
    }
    const indexFile = path.join(root, INDEX_FILE);
    if (!fs.existsSync(indexFile)) {
        throw new JianyingLocalImportError(
            `剪映草稿目录里没有 ${INDEX_FILE}：${root}。请先打开一次剪映专业版再试，或确认没有填成上层目录/素材目录`,
            "JIANYING_LOCAL_ROOT_UNRECOGNIZED");
    }
    let index: Record<string, any>;
    try {
        index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    } catch (error) {
        if (error instanceof SyntaxError) {
            throw new JianyingLocalImportError(
                `${INDEX_FILE} 不是有效 JSON，无法登记到剪映草稿列表；请先打开一次剪映让它重建索引后重试`,
                "JIANYING_LOCAL_INDEX_INVALID");
        }
        throw localImportError(error, "读取剪映草稿索引");
    }
    if (!index || typeof index !== "object" || !Array.isArray(index.all_draft_store)) {
        throw new JianyingLocalImportError(
            `${INDEX_FILE} 缺少 all_draft_store，无法登记到剪映草稿列表；请先打开一次剪映后重试`,
            "JIANYING_LOCAL_INDEX_INVALID");
    }

    const name = plan.draft.name;
    const folderPath = path.join(root, name);
    const now = options.now ?? new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`
        + `-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
    const backupRoot = options.backupRoot || path.join(os.tmpdir(), "jianying-import-backups");
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jianying-import-"));
    const stageFolder = path.join(stageRoot, name);
    let backupFolder: string | undefined;
    let draftId = "";
    let cover = false;
    let mediaBytes = 0;

    try {
        // 1) 临时目录里先拼出完整草稿：草稿文件 + 逐段复制的 materials + 封面。
        fs.mkdirSync(path.join(stageFolder, JIANYING_MATERIALS_DIR), { recursive: true });
        for (const [fileName, content] of Object.entries(plan.draft.files)) {
            if (ZIP_ONLY_FILES.has(fileName)) continue;
            fs.writeFileSync(path.join(stageFolder, fileName), content, "utf8");
        }
        for (const item of plan.media) {
            const destFile = path.join(stageFolder, JIANYING_MATERIALS_DIR, item.fileName);
            try {
                fs.copyFileSync(item.filePath, destFile);
            } catch (error) {
                throw new JianyingLocalImportError(
                    `段素材「${item.fileName}」复制失败：${(error as Error).message}；请重新检查后再导入`,
                    "JIANYING_LOCAL_MEDIA_CHANGED");
            }
            const size = fs.statSync(destFile).size;
            if (size !== item.bytes) {
                throw new JianyingLocalImportError(
                    `段素材「${item.fileName}」复制后大小与归档记录不一致（${size} ≠ ${item.bytes}）；归档文件可能刚被改写，请重新检查后再导入`,
                    "JIANYING_LOCAL_MEDIA_CHANGED");
            }
            if (/^[a-f0-9]{64}$/i.test(item.sha256) && selectedVideoArchiveDigest({filePath:destFile,sha256:item.sha256.toLowerCase()}) !== item.sha256.toLowerCase()) {
                throw new JianyingLocalImportError(
                    `段素材「${item.fileName}」复制后摘要与归档记录不一致；请重新检查后再导入`, "JIANYING_LOCAL_MEDIA_CHANGED");
            }
            mediaBytes += size;
        }
        const metaFile = path.join(stageFolder, "draft_meta_info.json");
        const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
        draftId = String(meta.draft_id || "");
        if (options.cover !== false && plan.media.length) {
            cover = (options.renderCover ?? makeJianyingDraftCover)(plan.media[0].filePath, path.join(stageFolder, COVER_FILE));
            if (cover) {
                // 剪映自己保存的封面字段是相对草稿文件夹的 draft_cover.jpg。
                meta.draft_cover = COVER_FILE;
                fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
            }
        }

        // 2) 登记条目先算好：同一草稿文件夹只留一条（重导入就地更新），按修改时间倒序排列（剪映自己的顺序）。
        const tmDraft = Number(meta.tm_draft_modified) || Math.floor(now.getTime() / 1000) * 1_000_000;
        const entry: Record<string, unknown> = {
            draft_cloud_last_action_download: false,
            draft_cloud_purchase_info: "",
            draft_cloud_template_id: "",
            draft_cloud_tutorial_info: "",
            draft_cloud_videocut_purchase_info: "",
            draft_cover: cover ? path.join(folderPath, COVER_FILE) : "",
            draft_fold_path: folderPath,
            draft_id: draftId,
            draft_is_ai_shorts: false,
            draft_is_invisible: false,
            draft_json_file: path.join(folderPath, "draft_content.json"),
            draft_name: name,
            draft_new_version: "",
            draft_root_path: root,
            draft_timeline_materials_size: mediaBytes,
            draft_type: "",
            tm_draft_cloud_completed: "",
            tm_draft_cloud_modified: 0,
            tm_draft_create: Number(meta.tm_draft_create) || tmDraft,
            tm_draft_modified: tmDraft,
            tm_draft_removed: 0,
            tm_duration: plan.draft.durationUs,
        };
        const store = index.all_draft_store
            .filter((item: Record<string, unknown>) => pathKey(item?.draft_fold_path) !== pathKey(folderPath))
            .concat(entry)
            .sort((a: Record<string, unknown>, b: Record<string, unknown>) =>
                (Number(b?.tm_draft_modified) || 0) - (Number(a?.tm_draft_modified) || 0));
        const nextIndex = JSON.stringify({ ...index, all_draft_store: store });

        // 3) 换入草稿目录：同名旧草稿先整体移到备份目录，再放入新草稿。
        const replacedExisting = fs.existsSync(folderPath);
        if (replacedExisting) {
            try {
                fs.mkdirSync(backupRoot, { recursive: true });
                backupFolder = path.join(backupRoot, `${name}-${stamp}`);
                moveDirectory(folderPath, backupFolder);
            } catch (error) {
                backupFolder = undefined;
                throw localImportError(error, "备份同名旧剪映草稿");
            }
        }
        try {
            moveDirectory(stageFolder, folderPath);
        } catch (error) {
            if (backupFolder) try { moveDirectory(backupFolder, folderPath); backupFolder = undefined; } catch { /* 保留备份，不改回 */ }
            throw localImportError(error, "写入剪映草稿文件夹");
        }

        // 4) 写剪映草稿索引；失败时回滚草稿文件夹，避免「目录里有草稿但列表看不到」。
        const tempIndex = `${indexFile}.infinite-canvas-${process.pid}.tmp`;
        try {
            try {
                fs.mkdirSync(backupRoot, { recursive: true });
                fs.copyFileSync(indexFile, path.join(backupRoot, `${INDEX_FILE}.${stamp}.bak`));
            } catch { /* 索引备份失败不影响导入 */ }
            fs.writeFileSync(tempIndex, nextIndex, "utf8");
            fs.renameSync(tempIndex, indexFile);
        } catch (error) {
            try { fs.rmSync(tempIndex, { force: true }); } catch { /* 清理失败不影响报错 */ }
            try { fs.rmSync(folderPath, { recursive: true, force: true }); } catch { /* 回滚失败时保留现场 */ }
            if (backupFolder) try { moveDirectory(backupFolder, folderPath); backupFolder = undefined; } catch { /* 保留备份，不改回 */ }
            throw localImportError(error, "登记剪映草稿列表");
        }

        return {
            name, folder: folderPath, draftId,
            clips: plan.draft.stats.clips, captions: plan.draft.stats.captions,
            durationUs: plan.draft.durationUs, mediaBytes, cover,
            registered: true, replacedExisting,
            ...(backupFolder ? { backupFolder } : {}),
            warnings: [...plan.preview.warnings, ...plan.warnings],
        };
    } finally {
        try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch { /* 临时目录可能已随换入移走 */ }
    }
}