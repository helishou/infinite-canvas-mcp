/**
 * 剪映草稿构建的后端等价实现（影策 streamDramaArchive 的移植）。
 *
 * 由 web/src/lib/jianying-draft.ts（草稿文件生成）、web/src/lib/acheng-delivery-export.ts
 * （段→clip / 字幕轨 / calibration / ZIP 打包）与 web/src/lib/production-subtitles.ts
 * （台词时间窗口径）逐条移植到 Node：草稿内容完全在服务端生成，媒体从 db.media_files
 * 的 filePath 以流式写入 ZIP，不依赖浏览器 fflate 打包。
 *
 * 本文件是纯构建层：不访问数据库，revision 复核与段三分类由 jianying-preflight +
 * EpisodeProductionService.prepareJianyingExport 负责。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { createReadStream } from "node:fs";
import { Zip, ZipPassThrough } from "fflate";

import { productionSourceFps } from "@basketikun/canvas-agent/drama/production-subtitles";
import { planJianyingSubtitles, subtitleIssueCsv, type SubtitleCalibration, type JianyingSubtitleReport } from "./jianying-subtitles.js";
export { productionSourceFps, DEFAULT_SUBTITLE_FPS, productionSubtitleTracks, cuesToSrt, srtTimestamp,
    type SubtitleCue, type SubtitleTrack } from "@basketikun/canvas-agent/drama/production-subtitles";
export { buildJianyingCaptions, type ShotClipSpan, type SubtitleCalibration, type JianyingSubtitleReport } from "./jianying-subtitles.js";
import { jianyingVideoSuffix, type DramaJianyingDraftPreview } from "./jianying-preflight.js";

// ---------------------------------------------------------------------------
// 错误类型（路由层据此返回 409 / 400）
// ---------------------------------------------------------------------------

/** 下载时 revision 与重新计算的交付指纹不一致：内容已变化，拒绝导出（影策 409 防篡改）。 */
export class JianyingRevisionConflictError extends Error {
    readonly code = "JIANYING_REVISION_CONFLICT";
    constructor(readonly expected: string, readonly current: string) {
        super(`剪映草稿内容已变化（预检 revision ${expected.slice(0, 12)}… 与当前 ${current.slice(0, 12)}… 不一致），请重新预检后再导出`);
        this.name = "JianyingRevisionConflictError";
    }
}

/** 未勾选放行项但预检存在不可导出 / 旧版本段。 */
export class JianyingExportBlockedError extends Error {
    readonly code: string;
    constructor(message: string, code: string, readonly details: Record<string, unknown> = {}) {
        super(message);
        this.name = "JianyingExportBlockedError";
        this.code = code;
    }
}

// ---------------------------------------------------------------------------
// 草稿文件生成（移植自 web/src/lib/jianying-draft.ts）
// ---------------------------------------------------------------------------

export const DRAFT_ROOT_PLACEHOLDER = "__CANVAS_DRAFT_ROOT__";
export const JIANYING_MATERIALS_DIR = "materials";
export const JIANYING_APP_VERSION = "5.9.0";

export type JianyingClip = {
    fileName: string;
    name?: string;
    durationUs: number;
    width?: number;
    height?: number;
};

export type JianyingCaption = { text: string; startUs: number; durationUs: number };

export type JianyingDraftOptions = {
    name: string;
    root?: string;
    width: number;
    height: number;
    fps: number;
    clips: readonly JianyingClip[];
    captions?: readonly JianyingCaption[];
    now?: Date;
    uuid?: () => string;
    hasCover?: boolean;
    includeSubtitleFile?: boolean;
};

export type JianyingDraft = {
    name: string;
    root: string;
    durationUs: number;
    srt: string;
    files: Record<string, string>;
    warnings: string[];
    stats: { clips: number; captions: number; skippedCaptions: number };
};

const unsafeName = /[\\/:*?"<>|\x00-\x1f]+/g;
const windowsRoot = /^[A-Za-z]:[\\/]/;
const EMPTY_MATERIAL_KEYS = [
    "ai_translates", "audio_balances", "audio_effects", "audio_fades", "audio_track_indexes", "audios", "beats", "canvases", "chromas",
    "color_curves", "digital_humans", "drafts", "effects", "flowers", "green_screens", "handwrites", "hsl", "images", "log_color_wheels",
    "loudnesses", "manual_deformations", "masks", "material_animations", "material_colors", "multi_language_refs", "placeholders",
    "plugin_effects", "primary_color_wheels", "realtime_denoises", "shapes", "smart_crops", "smart_relights", "sound_channel_mappings",
    "speeds", "stickers", "tail_leaders", "text_templates", "texts", "time_marks", "transitions", "video_effects", "video_trackings",
    "videos", "vocal_beautifys", "vocal_separations",
];

const record = (value: Record<string, unknown>) => value;

function reservedWindowsName(name: string) {
    const base = name.split(".")[0].toUpperCase();
    if (["CON", "PRN", "AUX", "NUL"].includes(base)) return true;
    return base.length === 4 && (base.startsWith("COM") || base.startsWith("LPT")) && base[3] >= "1" && base[3] <= "9";
}

export function safeDraftName(raw: string, fallback = "Acheng-Draft", limit = 120): string {
    let name = String(raw ?? "").replace(unsafeName, "-").trim().replace(/^[.\s]+|[.\s]+$/g, "");
    const runes = Array.from(name);
    if (runes.length > limit) name = runes.slice(0, limit).join("").trim();
    name = name.replace(/^[.\s]+|[.\s]+$/g, "");
    if (!name) name = fallback;
    if (reservedWindowsName(name)) name = `_${name}`;
    return name;
}

/** 只校验路径形态，不访问文件系统；Windows/UNC 统一成反斜杠，POSIX 保持斜杠。 */
export function normalizeDraftRoot(raw: string): string {
    let root = String(raw ?? "").trim();
    if (!root) throw new Error("请填写剪映草稿目录（本机绝对路径）");
    if (root.includes("你的用户名")) throw new Error("请把路径里的「你的用户名」换成电脑上的实际用户名");
    if (Array.from(root).length > 400 || root.includes('"') || /[\x00-\x1f\x7f]/.test(root)) throw new Error("剪映草稿目录包含无效字符");
    const windows = windowsRoot.test(root);
    const unc = root.startsWith("\\\\") || root.startsWith("//");
    if (!windows && !unc && !root.startsWith("/")) throw new Error("剪映草稿目录必须是 Windows / UNC / macOS 的绝对路径");
    let canonical = windows || unc ? root.replace(/\\/g, "/") : root;
    if (windows || unc) {
        const body = windows ? canonical.slice(3) : canonical.replace(/^\/\//, "");
        if (/[:*?<>|]/.test(body)) throw new Error("Windows 草稿目录包含无效字符");
        const parts = body.replace(/\/+$/, "").split("/");
        if (unc && parts.length < 3) throw new Error("请填写共享目录下的草稿文件夹，不能使用共享根目录");
        for (const part of parts) {
            if (!part || part.endsWith(".") || part.endsWith(" ") || reservedWindowsName(part)) throw new Error("Windows 草稿目录包含无效的文件夹名称");
        }
    }
    for (const part of canonical.split("/")) if (part === "." || part === "..") throw new Error("剪映草稿目录不能包含 . 或 .. 路径段");
    canonical = canonical.replace(/\/+$/, "");
    if (!canonical || (windows && canonical.length <= 2)) throw new Error("剪映草稿目录不能是磁盘根目录");
    return windows || unc ? canonical.replace(/\//g, "\\") : canonical;
}

function draftSeparator(root: string) {
    return windowsRoot.test(root) || root.startsWith("\\\\") ? "\\" : "/";
}

function draftFolderPath(root: string, name: string) {
    return `${root}${draftSeparator(root)}${name}`;
}

function draftMaterialPath(root: string, name: string, fileName: string) {
    return `${draftFolderPath(root, name)}${draftSeparator(root)}${JIANYING_MATERIALS_DIR}${draftSeparator(root)}${fileName}`;
}

function newUUID(random: () => string) {
    return random().toUpperCase();
}

function defaultUUID() {
    return crypto.randomUUID();
}

function timerange(start: number, duration: number) {
    return { start, duration };
}

function speedMaterial(uuid: () => string) {
    return { curve_speed: null, id: uuid(), mode: 0, speed: 1.0, type: "speed" };
}

function clipSettings(transformY: number) {
    return { alpha: 1.0, flip: { horizontal: false, vertical: false }, rotation: 0.0, scale: { x: 1.0, y: 1.0 }, transform: { x: 0.0, y: transformY } };
}

function baseSegment(uuid: () => string, materialId: string, start: number, duration: number, renderIndex: number, refs: string[], clip: ReturnType<typeof clipSettings>): Record<string, unknown> {
    return {
        enable_adjust: true, enable_color_correct_adjust: false, enable_color_curves: true, enable_color_match_adjust: false,
        enable_color_wheels: true, enable_lut: true, enable_smart_color_adjust: false, last_nonzero_volume: 1.0, reverse: false,
        track_attribute: 0, track_render_index: 0, visible: true, id: uuid(), material_id: materialId,
        target_timerange: timerange(start, duration), common_keyframes: [], keyframe_refs: [],
        speed: 1.0, volume: 1.0, extra_material_refs: refs, is_tone_modify: false,
        clip, uniform_scale: { on: true, value: 1.0 }, render_index: renderIndex,
    };
}

function track(uuid: () => string, kind: string, name: string, segments: unknown[]) {
    return { attribute: 0, flag: 0, id: uuid(), is_default_name: name === "", name, segments, type: kind };
}

function subtitleMaterial(id: string, text: string) {
    const content = JSON.stringify({
        styles: [{
            fill: { alpha: 1.0, content: { render_type: "solid", solid: { alpha: 1.0, color: [1, 1, 1] } } },
            range: [0, Array.from(text).length], size: 6.0, bold: false, italic: false, underline: false,
            strokes: [{ content: { solid: { alpha: 1.0, color: [0, 0, 0] } }, width: 0.08 }],
        }],
        text,
    });
    return {
        id, content, typesetting: 0, alignment: 1, letter_spacing: 0.0, line_spacing: 0.02,
        line_feed: 1, line_max_width: 0.82, force_apply_line_max_width: false, check_flag: 15, type: "subtitle", global_alpha: 1.0,
    };
}

function emptyMaterials(): Record<string, unknown[]> {
    const materials: Record<string, unknown[]> = {};
    for (const key of EMPTY_MATERIAL_KEYS) materials[key] = [];
    return materials;
}

export function jianyingSrtTime(us: number) {
    const ms = Math.max(0, Math.floor(us / 1000));
    return `${String(Math.floor(ms / 3_600_000)).padStart(2, "0")}:${String(Math.floor(ms / 60_000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
}

export function jianyingSrt(captions: readonly JianyingCaption[]) {
    let index = 0;
    let output = "";
    for (const caption of captions) {
        const text = String(caption.text ?? "").trim();
        if (!text || !(caption.durationUs > 0) || caption.startUs < 0) continue;
        index += 1;
        output += `${index}\n${jianyingSrtTime(caption.startUs)} --> ${jianyingSrtTime(caption.startUs + caption.durationUs)}\n${text}\n\n`;
    }
    return output;
}

export function buildJianyingDraft(options: JianyingDraftOptions): JianyingDraft {
    const warnings: string[] = [];
    const name = safeDraftName(options.name);
    if (name !== options.name) warnings.push(`草稿名称含非法字符，已规范化为「${name}」`);
    if (!(options.width > 0) || !(options.height > 0)) throw new Error("草稿缺少有效画面尺寸");
    if (!options.clips.length) throw new Error("草稿至少需要一个视频片段");
    let fps = Number(options.fps);
    if (!Number.isFinite(fps) || fps <= 0) { fps = 30; warnings.push("未取得有效 fps，草稿按 30fps 写入"); }
    else if (!Number.isInteger(fps)) warnings.push(`制作稿 fps 为 ${fps}（非整数），剪映可能按最接近的整数帧率导入，请核对音画同步`);

    const root = options.root?.trim() ? normalizeDraftRoot(options.root) : DRAFT_ROOT_PLACEHOLDER;
    if (root === DRAFT_ROOT_PLACEHOLDER) warnings.push("草稿目录未填写：先运行草稿文件夹内的 apply-draft-root.mjs 填入本机路径，再移入剪映草稿目录");
    const now = options.now ?? new Date();
    const uuid = () => newUUID(options.uuid ?? defaultUUID);
    const draftId = uuid();
    const materials = emptyMaterials();
    const videos: Record<string, unknown>[] = [];
    const speeds: ReturnType<typeof speedMaterial>[] = [];
    const videoSegments: Record<string, unknown>[] = [];
    const usedFileNames = new Set<string>();
    let cursor = 0;

    for (const clip of options.clips) {
        const fileName = String(clip.fileName ?? "").trim();
        const durationUs = Math.round(Number(clip.durationUs));
        if (!(durationUs > 0)) throw new Error(`视频片段「${clip.name || fileName}」的时长无效`);
        if (!fileName || /[\\/:*?"<>|\x00-\x1f]/.test(fileName) || fileName === "." || fileName === "..") throw new Error(`视频素材文件名无效：${fileName}`);
        if (usedFileNames.has(fileName.toLowerCase())) throw new Error(`草稿素材文件名重复：${fileName}`);
        usedFileNames.add(fileName.toLowerCase());
        const materialId = uuid();
        videos.push(record({
            audio_fade: null, category_id: "", category_name: "local", check_flag: 63487,
            crop: { upper_left_x: 0.0, upper_left_y: 0.0, upper_right_x: 1.0, upper_right_y: 0.0, lower_left_x: 0.0, lower_left_y: 1.0, lower_right_x: 1.0, lower_right_y: 1.0 },
            crop_ratio: "free", crop_scale: 1.0, duration: durationUs,
            height: typeof clip.height === "number" && clip.height > 0 ? clip.height : options.height,
            width: typeof clip.width === "number" && clip.width > 0 ? clip.width : options.width,
            id: materialId, local_material_id: "", material_id: materialId, material_name: String(clip.name || fileName).trim() || fileName,
            media_path: "", path: draftMaterialPath(root, name, fileName), type: "video",
        }));
        const speed = speedMaterial(uuid);
        speeds.push(speed);
        const segment = baseSegment(uuid, materialId, cursor, durationUs, 0, [speed.id], clipSettings(0));
        segment.source_timerange = timerange(0, durationUs);
        segment.hdr_settings = { intensity: 1.0, mode: 1, nits: 1000 };
        videoSegments.push(segment);
        cursor += durationUs;
    }

    const tracks: Record<string, unknown>[] = [track(uuid, "video", "", videoSegments)];
    const texts: ReturnType<typeof subtitleMaterial>[] = [];
    const usedCaptions: JianyingCaption[] = [];
    let skippedCaptions = 0;
    if (options.captions?.length) {
        const textSegments: Record<string, unknown>[] = [];
        for (const caption of options.captions) {
            const text = String(caption.text ?? "").trim();
            const startUs = Math.round(Number(caption.startUs));
            const durationUs = Math.round(Number(caption.durationUs));
            if (!text || !(durationUs > 0) || !(startUs >= 0) || startUs >= cursor) { skippedCaptions += 1; continue; }
            const clipped = Math.min(durationUs, cursor - startUs);
            const materialId = uuid();
            texts.push(subtitleMaterial(materialId, text));
            const speed = speedMaterial(uuid);
            const segment = baseSegment(uuid, materialId, startUs, clipped, 1, [speed.id], clipSettings(-0.8));
            segment.source_timerange = null;
            textSegments.push(segment);
            speeds.push(speed);
            usedCaptions.push({ text, startUs, durationUs: clipped });
        }
        if (textSegments.length) tracks.push(track(uuid, "text", "台词字幕", textSegments));
        if (skippedCaptions) warnings.push(`${skippedCaptions} 条字幕超出成片时长或为空，已跳过`);
    }

    materials.videos = videos;
    materials.speeds = speeds;
    materials.texts = texts;
    const platform = { app_id: 3704, app_source: "lv", app_version: JIANYING_APP_VERSION, os: "windows" };
    const unixSeconds = Math.floor(now.getTime() / 1000);
    const unixMicros = unixSeconds * 1_000_000;
    const content = record({
        canvas_config: { height: options.height, ratio: "original", width: options.width },
        color_space: 0,
        config: {
            adjust_max_index: 1, attachment_info: [], combination_max_index: 1, export_range: null, extract_audio_last_index: 1,
            lyrics_recognition_id: "", lyrics_sync: true, lyrics_taskinfo: [], maintrack_adsorb: true, material_save_mode: 0,
            multi_language_current: "none", multi_language_list: [], multi_language_main: "none", multi_language_mode: "none",
            original_sound_last_index: 1, record_audio_last_index: 1, sticker_max_index: 1, subtitle_keywords_config: null,
            subtitle_recognition_id: "", subtitle_sync: true, subtitle_taskinfo: [], system_font_list: [], video_mute: false, zoom_info_params: null,
        },
        cover: null, create_time: unixSeconds, duration: cursor, extra_info: null, fps,
        free_render_index_mode_on: false, group_container: null, id: draftId, keyframe_graph_list: [],
        keyframes: { adjusts: [], audios: [], effects: [], filters: [], handwrites: [], stickers: [], texts: [], videos: [] },
        last_modified_platform: platform, platform, materials, mutable_config: null, name,
        new_version: "110.0.0", relationships: [], render_index_track_mode_on: false, retouch_cover: null, source: "default",
        static_cover_image_path: "", time_marks: null, tracks, update_time: unixSeconds, version: 360000,
    });
    const folderPath = draftFolderPath(root, name);
    const meta = record({
        cloud_package_completed_time: "", draft_cloud_capcut_purchase_info: "", draft_cloud_last_action_download: false,
        draft_cloud_materials: [], draft_cloud_purchase_info: "", draft_cloud_template_id: "", draft_cloud_tutorial_info: "",
        draft_cloud_videocut_purchase_info: "", draft_cover: options.hasCover ? `${folderPath}${draftSeparator(root)}draft_cover.jpg` : "",
        draft_deeplink_url: "", draft_enterprise_info: { draft_enterprise_extra: "", draft_enterprise_id: "", draft_enterprise_name: "", enterprise_material: [] },
        draft_fold_path: folderPath, draft_id: draftId, draft_is_ai_packaging_used: false, draft_is_ai_shorts: false,
        draft_is_ai_translate: false, draft_is_article_video_draft: false, draft_is_from_deeplink: "false", draft_is_invisible: false,
        draft_materials: [0, 1, 2, 3, 6, 7, 8].map(type => ({ type, value: [] })),
        draft_materials_copied_info: [], draft_name: name, draft_new_version: "", draft_removable_storage_device: "",
        draft_root_path: root, draft_segment_extra_info: [], draft_type: "", tm_draft_cloud_completed: "",
        tm_draft_cloud_modified: 0, tm_draft_create: unixMicros, tm_draft_modified: unixMicros, tm_draft_removed: 0,
        tm_duration: cursor,
    });
    const contentJson = `${JSON.stringify(content, null, 2)}\n`;
    const metaJson = `${JSON.stringify(meta, null, 2)}\n`;
    const srt = jianyingSrt(usedCaptions);
    const files: Record<string, string> = {
        "draft_content.json": contentJson,
        // macOS 版剪映读 draft_info.json，内容与 draft_content.json 相同。
        "draft_info.json": contentJson,
        "draft_meta_info.json": metaJson,
        ...(options.includeSubtitleFile === false ? {} : { "台词字幕.srt": srt }),
        "导入说明.txt": [
            `${name}`,
            `视频片段 ${options.clips.length} 段 · 字幕 ${usedCaptions.length} 条 · 总时长 ${(cursor / 1_000_000).toFixed(3)}s · ${fps}fps`,
            "",
            "1. 关闭剪映，解压 ZIP 到任意临时目录。",
            ...(root === DRAFT_ROOT_PLACEHOLDER ? [
                `2. 若未填写草稿目录，先运行：node "jianying/${name}/apply-draft-root.mjs" "<剪映草稿目录的绝对路径>"`,
            ] : []),
            "把含有 materials 文件夹的整个草稿文件夹直接复制到剪映草稿目录，不要改名或多套一层。",
            "3. 重新打开剪映，在本地草稿列表打开同名草稿。若版本不识别，可按文件名前缀顺序导入 materials 的视频。",
            ...(options.includeSubtitleFile === false ? [] : ["台词字幕按分镜时间生成，请与实际对白核对；手动导入时使用草稿文件夹里的台词字幕.srt。"]),
            "草稿为硬切、speed=1、无转场/关键帧；其他剪映版本需要在本机核对。",
            "",
            ...warnings.map(item => `注意：${item}`),
            "",
        ].join("\n"),
        "apply-draft-root.mjs": draftRootApplyScript(name),
    };
    warnings.push("剪映草稿为私有格式（platform 5.9.0 / version 360000），不同客户端版本可能不兼容，需实际导入验收");
    return {
        name, root, durationUs: cursor, srt, files, warnings,
        stats: { clips: options.clips.length, captions: usedCaptions.length, skippedCaptions },
    };
}

function deepReplace(value: unknown, root: string): unknown {
    if (typeof value === "string") {
        if (!value.includes(DRAFT_ROOT_PLACEHOLDER)) return value;
        const replaced = value.split(`${DRAFT_ROOT_PLACEHOLDER}/`).join(`${root}${draftSeparator(root)}`).split(DRAFT_ROOT_PLACEHOLDER).join(root);
        return draftSeparator(root) === "\\" ? replaced.replace(/\//g, "\\") : replaced;
    }
    if (Array.isArray(value)) return value.map(item => deepReplace(item, root));
    if (value && typeof value === "object") {
        const output: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) output[key] = deepReplace(item, root);
        return output;
    }
    return value;
}

export function applyDraftRoot(files: Record<string, string>, rawRoot: string): Record<string, string> {
    const root = normalizeDraftRoot(rawRoot);
    const output: Record<string, string> = {};
    for (const [key, value] of Object.entries(files)) {
        output[key] = key.endsWith(".json")
            ? `${JSON.stringify(deepReplace(JSON.parse(value), root), null, 2)}\n`
            : value;
    }
    return output;
}

export function draftRootApplyScript(name: string) {
    return `// 用法：node jianying/${name}/apply-draft-root.mjs "<剪映草稿目录的绝对路径>"
// 只依赖 Node 内置模块；不联网、不改原视频文件。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLACEHOLDER = "__CANVAS_DRAFT_ROOT__";
const here = path.dirname(fileURLToPath(import.meta.url));
const rawRoot = process.argv[2];
if (!rawRoot) { console.error("缺少剪映草稿目录参数"); process.exit(1); }
const isWindows = /^[A-Za-z]:[\\\\/]/.test(rawRoot) || rawRoot.startsWith("\\\\\\\\");
let root = rawRoot.trim().replace(/[\\\\/]+$/, "");
if (isWindows) root = root.replace(/\\//g, "\\\\");
if (!/^[A-Za-z]:[\\\\/]/.test(root) && !root.startsWith("\\\\\\\\") && !root.startsWith("/")) {
  console.error("请填写 Windows / UNC / macOS 的绝对路径"); process.exit(1);
}
const joinedRoot = root + (isWindows ? "\\\\" : "/");
const replace = (value) => {
  if (typeof value === "string") {
    if (!value.includes(PLACEHOLDER)) return value;
    const replaced = value.split(PLACEHOLDER + "/").join(joinedRoot).split(PLACEHOLDER).join(root);
    return isWindows ? replaced.replace(/\\//g, "\\\\") : replaced;
  }
  if (Array.isArray(value)) return value.map(replace);
  if (value && typeof value === "object") {
    const out = {}; for (const [key, item] of Object.entries(value)) out[key] = replace(item); return out;
  }
  return value;
};
for (const file of ["draft_content.json", "draft_info.json", "draft_meta_info.json"]) {
  const target = path.join(here, file);
  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  fs.writeFileSync(target, JSON.stringify(replace(parsed), null, 2) + "\\n", "utf8");
}
console.log("草稿目录：" + root);
console.log("下一步：把 " + here + " 整个文件夹复制到剪映草稿目录，重启剪映后打开。");
`;
}

// ---------------------------------------------------------------------------
// 导出计划与流式 ZIP
// ---------------------------------------------------------------------------

export type JianyingExportMedia = { path: string; filePath: string; bytes: number; fileName: string; sha256: string; storageKey: string;
    targetId?: string; shotIds?: string[]; durationMs?: number; durationEstimated?: boolean; stale?: boolean; archivedSha256?: string | null };

export type JianyingExportPlan = {
    preview: DramaJianyingDraftPreview;
    name: string;
    draft: JianyingDraft;
    /** 草稿文件夹外的字幕条目（subtitles/...），captions=false 时为空。 */
    subtitleFiles: Record<string, string>;
    media: JianyingExportMedia[];
    captionCount: number;
    captions?: JianyingCaption[];
    subtitleByClip?: Record<string,JianyingCaption[]>;
    subtitleReport?: JianyingSubtitleReport;
    calibrationApplied: boolean;
    warnings: string[];
    fileName: string;
};

/** 把一集的可导出媒体读成占位符已替换的草稿 + 字幕计划；不写 ZIP、不访问用户本机草稿目录。 */
export function makeJianyingExportPlan(input: {
    preview: DramaJianyingDraftPreview;
    segments: Array<{ id?: string; shotIds: string[]; resultStorageKey: string; title: string; media: { filePath: string; bytes: number; sha256?: string | null; archivedSha256?:string|null; storageKey: string; mimeType?: string | null; width?: number | null; height?: number | null } | null }>;
    source: unknown;
    sourceHash: string;
    title: string;
    draftRoot?: string;
    captions?: boolean;
    width?: number;
    height?: number;
    calibration?: SubtitleCalibration | null;
}): JianyingExportPlan {
    const { preview, segments, source } = input;
    const name = safeDraftName(`${input.title || "剪映草稿"}-剪映草稿`);
    const warnings: string[] = [];
    const fps = productionSourceFps(source);
    const clips: JianyingClip[] = [];
    const media: JianyingExportMedia[] = [];
    const indexDigits = Math.max(3, String(preview.segments.length).length);

    preview.segments.forEach((seg, index) => {
        if (!seg.included) return;
        const segInput = segments[index];
        const durationUs = Math.max(1, Math.round(Number(seg.durationMs) * 1000));
        const storageKey = String(segInput?.resultStorageKey || "");
        const m = segInput?.media || null;
        if (!m?.filePath || !(m.bytes > 0) || !fs.existsSync(m.filePath))
            throw new JianyingExportBlockedError(`段「${seg.title}」的视频已不可读取，请重新检查后导出`, "JIANYING_MEDIA_CHANGED");
        const extension = jianyingVideoSuffix(m);
        if (!extension) throw new JianyingExportBlockedError(`段「${seg.title}」的视频封装格式未知，请核对归档素材后导出`, "JIANYING_MEDIA_CHANGED");
        const base = safeDraftName(String(seg.title || `segment-${index + 1}`).slice(0, 60), "clip", 60);
        const fileName = `${String(index + 1).padStart(indexDigits, "0")}-${base}.${extension}`;
        clips.push({
            fileName,
            name: String(seg.title || base),
            durationUs,
            ...(m?.width ? { width: m.width } : {}),
            ...(m?.height ? { height: m.height } : {}),
        });
        media.push({ path: `jianying/${name}/${JIANYING_MATERIALS_DIR}/${fileName}`, filePath: m.filePath, bytes: m.bytes,
            fileName, sha256: String(m.sha256 || ""), archivedSha256:m.archivedSha256, storageKey, targetId: segInput.id,
            shotIds: [...segInput.shotIds], durationMs: seg.durationMs, durationEstimated: seg.durationEstimated, stale: seg.stale });
    });

    if (!clips.length) throw new JianyingExportBlockedError("没有可导出的视频段，请先生成或修复素材", "JIANYING_NO_SEGMENTS");

    const subtitles=planJianyingSubtitles(source,segments,preview.segments,{captions:input.captions,
        sourceHash:input.sourceHash,calibration:input.calibration});
    const captions=subtitles.captions;
    warnings.push(...subtitles.warnings);
    const draft = buildJianyingDraft({
        name,
        width: input.width && input.height ? input.width : preview.canvas?.width ?? 1920,
        height: input.width && input.height ? input.height : preview.canvas?.height ?? 1080,
        includeSubtitleFile: input.captions !== false,
        fps,
        clips,
        captions,
        ...(input.draftRoot?.trim() ? { root: input.draftRoot } : {}),
    });
    warnings.push(...draft.warnings);

    // 备用 SRT 和草稿字幕来自同一个剪辑时间轴，均排除被跳过的段。
    const subtitleFiles: Record<string, string> = draft.srt ? { "subtitles/main.srt": draft.srt } : {};
    if (input.captions!==false) {
        subtitleFiles["subtitles/report.json"]=JSON.stringify(subtitles.report,null,2)+"\n";
        if (subtitles.report.unresolvedLines||subtitles.report.excludedLines) subtitleFiles["subtitles/待核对台词.csv"]=subtitleIssueCsv(subtitles.report);
    }
    const calibrationApplied=subtitles.report.calibration==="applied";

    const fileName = `${safeDraftName(input.title || "剪映草稿", "draft", 80)}-剪映草稿-r${preview.availableSegments}-${preview.revision.slice(0, 8)}.zip`;
    return { preview, name: draft.name, draft, subtitleFiles, media, captionCount: draft.stats.captions, captions, subtitleByClip:subtitles.byClip, ...(input.captions!==false?{subtitleReport:subtitles.report}:{}), calibrationApplied, warnings, fileName };
}

/** fflate 流式 ZIP 写入器：每个 chunk 直接交给 res.write，媒体按文件流逐段 push。 */
export class JianyingZipWriter {
    private readonly archive: Zip;
    private readonly done: Promise<void>;
    private resolveDone: () => void = () => undefined;
    private rejectDone: (error: Error) => void = () => undefined;
    private paused = false;
    private aborted = false;
    private activeStream?: ReturnType<typeof createReadStream>;
    private drainWaiters: Array<() => void> = [];

    constructor(private readonly write: (chunk: Uint8Array) => boolean | void) {
        this.done = new Promise<void>((resolve, reject) => { this.resolveDone = resolve; this.rejectDone = reject; });
        // The socket may close while a media stream is paused. Install a
        // rejection handler now; end() still observes the original rejection.
        void this.done.catch(()=>undefined);
        this.archive = new Zip((error, chunk, final) => {
            if (error) { this.rejectDone(error); return; }
            if (chunk?.length) {
                let ok: boolean | void = true;
                try { ok = this.write(chunk); }
                catch (failure) { this.rejectDone(failure instanceof Error ? failure : new Error(String(failure))); return; }
                if (ok === false) this.paused = true;
            }
            if (final) this.resolveDone();
        });
    }

    addBytes(path: string, data: Uint8Array) {
        this.assertActive();
        const file = new ZipPassThrough(path);
        this.archive.add(file);
        file.push(data, true);
    }

    addText(path: string, text: string) {
        this.addBytes(path, new TextEncoder().encode(text));
    }

    /** res.write 返回 false 时路由监听 drain 调 resume，避免大媒体把内存吃满。 */
    resume() {
        this.paused = false;
        const waiters = this.drainWaiters.splice(0);
        for (const waiter of waiters) waiter();
    }

    private assertActive() { if(this.aborted)throw new Error("ZIP 写入已终止"); }
    async addFile(path: string, filePath: string, expected?: { bytes: number; sha256: string }) {
        this.assertActive();
        const file = new ZipPassThrough(path);
        this.archive.add(file);
        const hash = crypto.createHash("sha256");
        let bytes = 0;
        const stream=this.activeStream=createReadStream(filePath);
        try {
            for await (const chunk of stream) {
                hash.update(chunk as Buffer); bytes += (chunk as Buffer).length;
                if (this.paused) await new Promise<void>(resolve => this.drainWaiters.push(resolve));
                this.assertActive();
                file.push(Uint8Array.from(chunk as Buffer), false);
            }
            this.assertActive();
        } catch(error) {
            this.assertActive();
            throw error;
        } finally {
            if(this.activeStream===stream)this.activeStream=undefined;
        }
        const actual = hash.digest("hex");
        if (expected && (bytes !== expected.bytes || /^[a-f0-9]{64}$/i.test(expected.sha256) && actual !== expected.sha256.toLowerCase())) {
            this.terminate();
            // The route handles the streaming failure. Never issue a successful ZIP manifest.
            await this.done.catch(() => undefined);
            throw new JianyingExportBlockedError("导出期间选片归档内容发生变化", "JIANYING_MEDIA_CHANGED");
        }
        file.push(new Uint8Array(0), true);
        return actual;
    }

    async end() {
        if(!this.aborted)this.archive.end();
        await this.done;
    }

    terminate() {
        if(this.aborted)return;
        this.aborted=true;
        this.resume();
        this.activeStream?.destroy();
        this.archive.terminate();
        this.rejectDone(new Error("ZIP 写入已终止"));
    }
}

/** 把完整导出计划写进 ZIP：草稿文件 → 字幕 → 媒体流 → manifest。 */
export async function writeJianyingExport(plan: JianyingExportPlan, writer: JianyingZipWriter, deliveryManifest?: unknown) {
    for (const [fileName, content] of Object.entries(plan.draft.files)) {
        writer.addText(`jianying/${plan.draft.name}/${fileName}`, content);
    }
    for (const [path, content] of Object.entries(plan.subtitleFiles)) writer.addText(path, content);
    const exportedDigests = new Map<string, string>();
    for (const item of plan.media) exportedDigests.set(item.path, await writer.addFile(item.path, item.filePath, item));
    const manifest = {
        contract: "jianying-export-v1",
        revision: plan.preview.revision,
        draftRoot: plan.preview.draftRoot,
        name: plan.draft.name,
        folder: `jianying/${plan.draft.name}`,
        draft: plan.draft.stats,
        durationUs: plan.draft.durationUs,
        preview: {
            totalSegments: plan.preview.totalSegments, availableSegments: plan.preview.availableSegments,
            missingSegments: plan.preview.missingSegments, staleSegments: plan.preview.staleSegments,
            captionCount: plan.preview.captionCount, mediaBytes: plan.preview.mediaBytes,
        },
        media: plan.media.map(item => {
            const archived=item.archivedSha256===undefined?item.sha256:item.archivedSha256;
            return { path: item.path, storageKey: item.storageKey, sha256: exportedDigests.get(item.path),
            archivedSha256: archived&&/^[a-f0-9]{64}$/i.test(archived) ? archived : null,
            archiveVerified: !!archived&&/^[a-f0-9]{64}$/i.test(archived) && exportedDigests.get(item.path) === archived.toLowerCase(),
            bytes: item.bytes, targetId: item.targetId, shotIds: item.shotIds, durationMs: item.durationMs,
            durationEstimated: item.durationEstimated, inputOutdated: item.stale }; }),
        subtitles: { captionCount: plan.captionCount, calibrated: plan.calibrationApplied,
            ...(plan.subtitleReport?{report:plan.subtitleReport}:{}) },
        ...(deliveryManifest!==undefined?{delivery:deliveryManifest}:{}),
        warnings: [...plan.warnings, ...plan.preview.warnings],
    };
    writer.addText("manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
    if (deliveryManifest!==undefined) writer.addText("delivery-manifest.json",JSON.stringify(deliveryManifest,null,2)+"\n");
    writer.addText("README.txt", [
        plan.draft.name,
        `revision ${plan.preview.revision}`,
        `视频 ${plan.draft.stats.clips} 段 · 字幕 ${plan.draft.stats.captions} 条 · ${(plan.draft.durationUs / 1_000_000).toFixed(3)}s`,
        "",
        "1. 关闭剪映，解压 ZIP 到任意临时目录。",
        ...(plan.draft.root === DRAFT_ROOT_PLACEHOLDER ? ["2. 未填写草稿目录时，先按草稿文件夹内的导入说明写入本机路径。"] : []),
        `把 jianying/${plan.draft.name} 整个文件夹（含 materials）移入剪映草稿目录，不要改名或多套一层。`,
        "重新打开剪映，从本地草稿列表进入。若版本不识别，按文件名前缀顺序导入 materials 的视频，再导入同目录的台词字幕（如有）。",
        ...plan.warnings.map(item => `注意：${item}`),
        "",
    ].join("\n"));
    await writer.end();
}
