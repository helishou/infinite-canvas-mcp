/**
 * 一键导入剪映：把导出计划直接写进本机剪映草稿目录，并登记到剪映草稿索引 root_meta_info.json。
 *
 * ZIP 导出只生成压缩包、不碰电脑文件（适合转交给别的机器）；一键导入是「Backend 与剪映在同一台
 * 电脑」时的主路径：草稿文件 + materials + 封面直接落到 <剪映草稿目录>/<草稿名>，再把条目写进
 * root_meta_info.json，重新打开剪映就能在本地草稿列表里看到，不再让用户下载 ZIP 再手动解压、
 * 挪文件夹、补登记。
 *
 * 每次导入创建独立交付版本与草稿 ID；旧稿不移走、不覆盖、不修改。先独占创建新目录，
 * 逐项写入并校验，再登记索引。同一目录的并发导入串行保护；索引中途被剪映改写时拒绝登记。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import os from "node:os";
import path from "node:path";

import { mediaToolPath } from "../engine-contract/media-tools.js";
import { DRAFT_ROOT_PLACEHOLDER, JIANYING_MATERIALS_DIR, safeDraftName, type JianyingExportPlan } from "./jianying-export.js";

const INDEX_FILE = "root_meta_info.json";
const COVER_FILE = "draft_cover.jpg";
const LOCK_FILE = ".infinite-canvas-jianying-import.lock";
/** 只服务于「下载 ZIP 后手动解压」的文件，直接落盘时不需要。 */
const ZIP_ONLY_FILES = new Set(["apply-draft-root.mjs", "导入说明.txt"]);

export class JianyingLocalImportError extends Error {
    constructor(message: string, readonly code: string, readonly details: Record<string, unknown> = {}) {
        super(message);
        this.name = "JianyingLocalImportError";
    }
}

export type JianyingLocalImportOptions = {
    /** root_meta_info.json 索引的独立备份目录；不传就放系统临时目录。 */
    backupRoot?: string;
    /** 是否尝试生成草稿封面（draft_cover.jpg）；默认 true，ffmpeg 不可用时静默跳过。 */
    cover?: boolean;
    /** 测试注入口：替换封面生成实现。 */
    renderCover?: (videoPath: string, destPath: string) => boolean;
    now?: Date;
    /** Folder-project source and verified selection provenance, retained in the
     * newly created draft alongside the exact copied media. */
    deliveryEvidence?: unknown;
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
    /** 保留旧接口兼容，新版本始终不替换已有草稿。 */
    replacedExisting: false;
    backupFolder?: string;
    deliveryVersion: number;
    /** 实际交付字节的 SHA-256，按未改变的素材文件名读取。 */
    mediaSha256ByFileName: Record<string, string>;
    warnings: string[];
};

/** 路径比较键：剪映自己写正斜杠、外部导入写反斜杠，统一后再比。 */
function pathKey(value: unknown) {
    return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 独占登记，避免两个 Backend 同时读改写同一份剪映索引。
 * 剪映不会遵守本锁，因此导入要求先关闭剪映；另以索引字节复核检测外部写入。
 * 崩溃遗留锁宁可保留并报错，不能自动删除不确定是否属于另一实例的锁。
 */
function acquireImportLock(root: string) {
    const lockPath = path.join(root, LOCK_FILE);
    let fd: number;
    try {
        fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new JianyingLocalImportError(
                "另一项剪映导入正在进行或上次导入异常中断；请等待导入结束。如已确认无导入进程，可清理草稿目录遗留的 .infinite-canvas-jianying-import.lock 后重试。",
                "JIANYING_LOCAL_BUSY");
        }
        throw localImportError(error, "锁定剪映草稿目录");
    }
    const token = randomUUID();
    try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }));
    } catch (error) {
        try { fs.unlinkSync(lockPath); } catch { /* fail closed */ }
        throw localImportError(error, "写入剪映导入锁");
    } finally { fs.closeSync(fd); }
    const release = () => {
        try {
            if (JSON.parse(fs.readFileSync(lockPath, "utf8")).token === token) fs.unlinkSync(lockPath);
        } catch { /* lock may be inaccessible; do not remove another holder's lock */ }
    };
    process.once("exit", release);
    return () => { process.removeListener("exit", release); release(); };
}

function nextDelivery(root: string, baseName: string, store: Record<string, unknown>[]) {
    // Use case-insensitive comparisons even on Linux: the same exported project
    // may eventually be imported by the Windows client.
    const existingNames = new Set(fs.readdirSync(root).map(name => pathKey(name)));
    const existingPaths = new Set(store.map(item => pathKey(item?.draft_fold_path)));
    for (const item of store) {
        existingNames.add(pathKey(item?.draft_name));
        // Stale index rows may lack a draft_name but still reserve the folder.
        existingNames.add(pathKey(String(item?.draft_fold_path ?? "").replace(/\\/g, "/").split("/").at(-1)));
    }
    const prefix = safeDraftName(baseName, "Acheng-Draft", 106) + "-交付";
    let highest = 0;
    for (const existing of existingNames) {
        if (!existing.startsWith(pathKey(prefix))) continue;
        const suffix = existing.slice(pathKey(prefix).length);
        const version = /^\d+$/.test(suffix) ? Number(suffix) : 0;
        if (Number.isSafeInteger(version) && version > highest) highest = version;
    }
    for (let deliveryVersion = highest + 1; Number.isSafeInteger(deliveryVersion); deliveryVersion += 1) {
        const name = prefix + String(deliveryVersion).padStart(2, "0");
        const folder = path.join(root, name);
        if (!existingNames.has(pathKey(name)) && !existingPaths.has(pathKey(folder))) {
            // The caller owns only this freshly created directory, never an
            // existing directory (including an empty one, junction or symlink).
            try { fs.mkdirSync(folder); return { name, folder, deliveryVersion }; }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw localImportError(error, "创建新版剪映草稿");
            }
        }
    }
    throw new JianyingLocalImportError("剪映交付版本号超出范围，未创建草稿", "JIANYING_LOCAL_WRITE_FAILED");
}

function checkedDraftFiles(plan: JianyingExportPlan, name: string, folder: string, root: string, draftId: string, now: Date) {
    // Do not globally replace name/path strings; subtitle text may contain the
    // old draft name verbatim. Only rewrite generated draft identity and paths.
    const files = { ...plan.draft.files };
    const seconds = Math.floor(now.getTime() / 1000);
    const content = JSON.parse(files["draft_content.json"]) as Record<string, any>;
    const info = JSON.parse(files["draft_info.json"]) as Record<string, any>;
    const meta = JSON.parse(files["draft_meta_info.json"]) as Record<string, any>;
    if (!content || !meta || !info || content.id !== meta.draft_id ||
        JSON.stringify(info) !== JSON.stringify(content) || !Array.isArray(content.materials?.videos) ||
        content.materials.videos.length !== plan.media.length) {
        throw new JianyingLocalImportError("生成的剪映草稿结构与素材清单不一致", "JIANYING_LOCAL_DRAFT_INVALID");
    }
    content.id = draftId;
    content.name = name;
    content.create_time = content.update_time = seconds;
    const unique = new Set<string>();
    for (const [i, item] of plan.media.entries()) {
        const video = content.materials.videos[i];
        const fileName = item.fileName;
        if (!fileName || fileName !== path.basename(fileName) || /[\\/:*?"<>|\x00-\x1f]/.test(fileName) ||
            fileName === "." || fileName === ".." || unique.has(fileName.toLowerCase()) ||
            typeof video?.path !== "string" || video.path.replace(/\\/g, "/").split("/").at(-1) !== fileName) {
            throw new JianyingLocalImportError("生成的剪映草稿包含无效或不匹配的素材文件名", "JIANYING_LOCAL_DRAFT_INVALID");
        }
        unique.add(fileName.toLowerCase());
        video.path = path.join(folder, JIANYING_MATERIALS_DIR, fileName);
    }
    meta.draft_id = draftId;
    meta.draft_name = name;
    meta.draft_fold_path = folder;
    meta.draft_root_path = root;
    meta.draft_cover = "";
    meta.tm_draft_create = meta.tm_draft_modified = seconds * 1_000_000;
    files["draft_content.json"] = files["draft_info.json"] = JSON.stringify(content, null, 2) + "\n";
    files["draft_meta_info.json"] = JSON.stringify(meta, null, 2) + "\n";
    return { files, meta };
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
    const releaseLock = acquireImportLock(root);
    try {
        return createLocalDelivery(plan, options, root, indexFile);
    } finally { releaseLock(); }
}

function createLocalDelivery(plan: JianyingExportPlan, options: JianyingLocalImportOptions, root: string, indexFile: string): JianyingLocalImportResult {
    let index: Record<string, any>;
    let indexBytes: Buffer;
    try {
        if (!fs.lstatSync(indexFile).isFile()) {
            throw new JianyingLocalImportError("剪映草稿索引不是普通文件，未进行任何覆盖", "JIANYING_LOCAL_INDEX_INVALID");
        }
        indexBytes = fs.readFileSync(indexFile);
        index = JSON.parse(indexBytes.toString("utf8"));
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

    const now = options.now ?? new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const backupRoot = options.backupRoot || path.join(os.tmpdir(), "jianying-import-backups");
    const {name, folder:folderPath,deliveryVersion} = nextDelivery(root, plan.draft.name, index.all_draft_store);
    const ownedFolder = fs.lstatSync(folderPath);
    const folderStillOwned = () => {
        const live = fs.lstatSync(folderPath,{throwIfNoEntry:false});
        return !!live?.isDirectory() && !live.isSymbolicLink() && live.dev === ownedFolder.dev && live.ino === ownedFolder.ino;
    };
    // Always allocate a fresh draft ID, even when the same plan is reused.
    const ids = new Set(index.all_draft_store.map((item:Record<string, unknown>)=>String(item?.draft_id??"").toUpperCase()));
    let draftId: string;
    do { draftId = randomUUID().toUpperCase(); } while (ids.has(draftId));
    let cover = false;
    let mediaBytes = 0;
    let published = false;
    const mediaSha256ByFileName: Record<string,string> = Object.create(null);
    const tempIndex = `${indexFile}.infinite-canvas-${randomUUID()}.tmp`;
    // The newly reserved directory belongs only to this operation. Never
    // modify another project directory or mutate the caller's export plan.
    try {
        const { files, meta } = checkedDraftFiles(plan, name, folderPath, root, draftId, now);
        fs.mkdirSync(path.join(folderPath, JIANYING_MATERIALS_DIR));
        for (const item of plan.media) {
            const destFile = path.join(folderPath, JIANYING_MATERIALS_DIR, item.fileName);
            try {
                fs.copyFileSync(item.filePath, destFile, fs.constants.COPYFILE_EXCL);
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
            const digest = selectedVideoArchiveDigest({filePath:destFile,sha256:/^[a-f0-9]{64}$/i.test(item.sha256) ? item.sha256.toLowerCase() : undefined});
            if (!digest) {
                throw new JianyingLocalImportError(
                    `段素材「${item.fileName}」复制后摘要与归档记录不一致；请重新检查后再导入`, "JIANYING_LOCAL_MEDIA_CHANGED");
            }
            mediaSha256ByFileName[item.fileName] = digest;
            mediaBytes += size;
        }
        if (options.cover !== false && plan.media.length) {
            const copiedVideo = path.join(folderPath, JIANYING_MATERIALS_DIR, plan.media[0].fileName);
            cover = (options.renderCover ?? makeJianyingDraftCover)(copiedVideo, path.join(folderPath, COVER_FILE));
            if (cover) {
                meta.draft_cover = COVER_FILE;
                files["draft_meta_info.json"] = JSON.stringify(meta,null,2)+"\n";
            }
        }
        // Register only a complete set of material bytes. This also catches a
        // mutation while the optional ffmpeg cover was being rendered.
        if (!folderStillOwned() || plan.media.some(item =>
            selectedVideoArchiveDigest({filePath:path.join(folderPath,JIANYING_MATERIALS_DIR,item.fileName),
                sha256:mediaSha256ByFileName[item.fileName]})!==mediaSha256ByFileName[item.fileName])) {
            throw new JianyingLocalImportError("剪映草稿素材在登记前已变化，未进行登记", "JIANYING_LOCAL_MEDIA_CHANGED");
        }
        for (const [fileName, content] of Object.entries(files)) {
            if (ZIP_ONLY_FILES.has(fileName)) continue;
            if (fileName !== path.basename(fileName) || /[\\/:*?"<>|\x00-\x1f]/.test(fileName) || fileName === "." || fileName === "..") {
                throw new JianyingLocalImportError("生成的剪映草稿文件名无效", "JIANYING_LOCAL_DRAFT_INVALID");
            }
            fs.writeFileSync(path.join(folderPath, fileName), content, { encoding:"utf8", flag:"wx" });
        }

        // Retain the author's unresolved-dialogue report and optional source
        // evidence in this new delivery only; do not invent timed captions.
        if (options.deliveryEvidence !== undefined) {
            const subtitleDir=path.join(folderPath,"subtitles");
            const entries=Object.entries(plan.subtitleFiles);
            if(entries.length){
                fs.mkdirSync(subtitleDir);
                for(const [name,content] of entries){
                    if(!["subtitles/main.srt","subtitles/report.json","subtitles/待核对台词.csv"].includes(name))
                        throw new JianyingLocalImportError("生成的字幕交付文件名无效","JIANYING_LOCAL_DRAFT_INVALID");
                    fs.writeFileSync(path.join(subtitleDir,name.slice("subtitles/".length)),content,{encoding:"utf8",flag:"wx"});
                }
            }
            fs.writeFileSync(path.join(folderPath,"delivery-manifest.json"),JSON.stringify({
                contract:"folder-local-delivery-v1",revision:plan.preview.revision,draftId,deliveryVersion,
                media:plan.media.map(item=>({clipId:item.targetId,fileName:item.fileName,sha256:mediaSha256ByFileName[item.fileName],durationMs:item.durationMs})),
                evidence:options.deliveryEvidence,
            },null,2)+"\n",{encoding:"utf8",flag:"wx"});
        }

        const tmDraft = Number(meta.tm_draft_modified);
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
            tm_draft_create: Number(meta.tm_draft_create),
            tm_draft_modified: tmDraft,
            tm_draft_removed: 0,
            tm_duration: plan.draft.durationUs,
        };
        // Preserve every old index entry byte-for-byte as parsed data. Do not
        // filter by same name, remove stale rows or reorder users' existing list.
        const nextIndex = JSON.stringify({...index,all_draft_store:[entry,...index.all_draft_store]});
        try {
            fs.mkdirSync(backupRoot,{recursive:true});
            fs.writeFileSync(path.join(backupRoot,`${INDEX_FILE}.${stamp}-${draftId}.bak`),indexBytes,{flag:"wx"});
            fs.writeFileSync(tempIndex,nextIndex,{encoding:"utf8",flag:"wx"});
            // Last-moment compare so a changed external index is not overwritten
            // by the old snapshot. The external editor must still be closed:
            // regular files offer no atomic compare-and-swap against its writer.
            if (!fs.lstatSync(indexFile).isFile() || !fs.readFileSync(indexFile).equals(indexBytes)) {
                throw new JianyingLocalImportError("剪映索引在导入期间已变化，旧草稿未改动。请关闭剪映再重试。","JIANYING_LOCAL_INDEX_CHANGED");
            }
            fs.renameSync(tempIndex,indexFile);
            published = true;
        } catch (error) { throw localImportError(error,"登记剪映草稿列表"); }

        return {
            name, folder: folderPath, draftId, deliveryVersion, mediaSha256ByFileName,
            clips: plan.draft.stats.clips, captions: plan.draft.stats.captions,
            durationUs: plan.draft.durationUs, mediaBytes, cover,
            registered: true, replacedExisting:false,
            warnings: [...plan.preview.warnings, ...plan.warnings],
        };
    } catch (error) {
        throw localImportError(error,"写入新版剪映草稿");
    } finally {
        try { fs.rmSync(tempIndex,{force:true}); } catch { /* preserve failure evidence */ }
        if (!published) {
            // Only the newly created folder belongs to this import. Never move,
            // remove or restore an existing user draft or its materials.
            try { if (folderStillOwned()) fs.rmSync(folderPath,{recursive:true,force:true}); } catch { /* retain incomplete folder rather than touch old drafts */ }
        }
    }
}
