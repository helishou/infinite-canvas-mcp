import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { makeJianyingExportPlan } from "./jianying-export.js";
import { importJianyingDraftLocal, JianyingLocalImportError } from "./jianying-local-import.js";

const source = {
    version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    style_policy: "waived", style_policy_reason: "fixture",
    subject_registry: [], character_registry: [], scene_registry: [{ id: "room", name: "Room" }],
    script_scenes: [], asset_plan: [],
    ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] },
    utterances: [{ id: "u1", text: "你好世界台词", speakerName: "甲" }],
    shots: [
        { id: "s1", title: "镜头一", timeline_id: "main", story_order: 0, duration_frames: 120,
            utterance_refs: [{ utteranceId: "u1", textStart: 0, textEnd: 6, localStartFrame: 0, localEndFrame: 48, role: "speaker" }] },
    ],
    segments: [{ id: "seg1", timeline_id: "main", shot_ids: ["s1"], mode: "T2VA" }],
};

/** 搭一个像模像样的「剪映草稿目录」：含 root_meta_info.json 与一条已有草稿的索引。 */
function makeDraftRoot(prefix: string) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const root = path.join(base, "com.lveditor.draft");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "root_meta_info.json"), JSON.stringify({
        all_draft_store: [{
            draft_cover: "", draft_fold_path: path.join(root, "旧草稿"), draft_id: "OLD-DRAFT-ID",
            draft_json_file: path.join(root, "旧草稿", "draft_content.json"), draft_name: "旧草稿",
            draft_root_path: root, draft_timeline_materials_size: 1, tm_draft_create: 1_000_000,
            tm_draft_modified: 1_000_000, tm_duration: 1_000_000,
        }],
        draft_ids: 3,
        root_path: root,
    }), "utf8");
    return { base, root };
}

function makeFixture(base: string, root: string, title = "第 1 集") {
    const videoPath = path.join(base, "clip.mp4");
    const video = Buffer.from("video-bytes-fixture");
    fs.writeFileSync(videoPath, video);
    const preview = {
        draftRoot: root, revision: "a".repeat(64), totalSegments: 1, availableSegments: 1,
        missingSegments: 0, staleSegments: 0, durationMs: 5_000, mediaBytes: video.length,
        captionCount: 1, segments: [{ index: 0, title: "第一段", included: true, stale: false, durationMs: 5_000, durationEstimated: false }],
        warnings: ["部分视频与草稿画幅不同，导入后请核对画面构图"],
    };
    const plan = makeJianyingExportPlan({
        preview, draftRoot: root,
        segments: [{ shotIds: ["s1"], resultStorageKey: "media/one.mp4", title: "第一段",
            media: { storageKey: "media/one.mp4", filePath: videoPath, bytes: video.length, sha256: createHash("sha256").update(video).digest("hex"), mimeType: "video/mp4" } }],
        source, sourceHash: "src-hash", title,
    });
    return { plan, video };
}

test("一键导入：草稿文件 + materials 直接落进剪映目录，并登记 root_meta_info.json", t => {
    const { base, root } = makeDraftRoot("jianying-import-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const { plan, video } = makeFixture(base, root);
    const backupRoot = path.join(base, "backups");

    const result = importJianyingDraftLocal(plan, { cover: false, backupRoot });
    assert.equal(result.name, plan.draft.name);
    assert.equal(result.folder, path.join(root, plan.draft.name));
    assert.equal(result.clips, 1);
    assert.equal(result.captions, 1);
    assert.equal(result.mediaBytes, video.length);
    assert.equal(result.registered, true);
    assert.equal(result.replacedExisting, false);
    assert.equal(result.cover, false);
    assert.ok(result.warnings.includes("部分视频与草稿画幅不同，导入后请核对画面构图"), "预检警告随结果带出");

    const folder = path.join(root, plan.draft.name);
    // 直接落盘不需要 ZIP 专用文件（手动解压说明 / 占位符替换脚本）。
    for (const file of ["draft_content.json", "draft_info.json", "draft_meta_info.json", "台词字幕.srt"]) {
        assert.ok(fs.existsSync(path.join(folder, file)), `缺少 ${file}`);
    }
    assert.equal(fs.existsSync(path.join(folder, "apply-draft-root.mjs")), false);
    assert.equal(fs.existsSync(path.join(folder, "导入说明.txt")), false);

    const content = JSON.parse(fs.readFileSync(path.join(folder, "draft_content.json"), "utf8"));
    const mediaName = plan.media[0].fileName;
    assert.equal(content.materials.videos.length, 1);
    assert.equal(content.materials.videos[0].path, path.join(folder, "materials", mediaName),
        "草稿里的素材路径直接指向剪映目录里的文件");
    assert.deepEqual(fs.readFileSync(path.join(folder, "materials", mediaName)), video, "素材逐字节复制");
    const meta = JSON.parse(fs.readFileSync(path.join(folder, "draft_meta_info.json"), "utf8"));
    assert.equal(meta.draft_fold_path, folder);
    assert.equal(meta.draft_cover, "", "没生成封面时草稿 meta 的封面字段留空");

    // 登记进 root_meta_info.json：新条目按修改时间倒序排在前面，旧条目原样保留。
    const index = JSON.parse(fs.readFileSync(path.join(root, "root_meta_info.json"), "utf8"));
    assert.equal(index.draft_ids, 3, "未改动的索引字段原样保留");
    assert.equal(index.root_path, root);
    assert.equal(index.all_draft_store.length, 2);
    const entry = index.all_draft_store[0];
    assert.equal(entry.draft_name, plan.draft.name);
    assert.equal(entry.draft_fold_path, folder);
    assert.equal(entry.draft_id, meta.draft_id);
    assert.equal(entry.draft_json_file, path.join(folder, "draft_content.json"));
    assert.equal(entry.draft_root_path, root);
    assert.equal(entry.draft_timeline_materials_size, video.length);
    assert.equal(entry.tm_duration, plan.draft.durationUs);
    assert.equal(entry.draft_cover, "");
    assert.equal(index.all_draft_store[1].draft_name, "旧草稿", "已有草稿条目不受影响");
    assert.equal(fs.readdirSync(backupRoot).some(name => /^root_meta_info\.json\..*\.bak$/.test(name)), true,
        "索引覆盖前留了备份");
});

test("一键导入：同一集再导入会备份并替换同名草稿，索引里只留一条", t => {
    const { base, root } = makeDraftRoot("jianying-reimport-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const backupRoot = path.join(base, "backups");
    const first = makeFixture(base, root);
    const firstResult = importJianyingDraftLocal(first.plan, { cover: false, backupRoot });
    assert.equal(firstResult.replacedExisting, false);

    // 在旧草稿里留一个「用户改动」文件，验证重导入后它被移进了备份。
    fs.writeFileSync(path.join(firstResult.folder, "用户改动.txt"), "keep me", "utf8");
    const second = makeFixture(base, root, "第 1 集");
    const secondResult = importJianyingDraftLocal(second.plan, { cover: false, backupRoot, now: new Date(2026, 11, 25, 1, 2, 3) });
    assert.equal(secondResult.replacedExisting, true);
    assert.ok(secondResult.backupFolder, "旧草稿有备份路径");
    assert.equal(fs.existsSync(path.join(secondResult.backupFolder!, "用户改动.txt")), true, "旧草稿完整保留在备份里");
    assert.equal(fs.existsSync(path.join(secondResult.folder, "用户改动.txt")), false, "新草稿目录只含本次导出的文件");

    const index = JSON.parse(fs.readFileSync(path.join(root, "root_meta_info.json"), "utf8"));
    const entries = index.all_draft_store.filter((item: any) => item.draft_fold_path === secondResult.folder);
    assert.equal(entries.length, 1, "同一文件夹只登记一条");
    const meta = JSON.parse(fs.readFileSync(path.join(secondResult.folder, "draft_meta_info.json"), "utf8"));
    assert.equal(entries[0].draft_id, meta.draft_id, "索引里的 draft_id 与草稿文件一致");
    assert.equal(entries[0].draft_id, secondResult.draftId);
    assert.equal(index.all_draft_store.filter((item: any) => item.draft_name === "旧草稿").length, 1);
});

test("一键导入：生成封面时写 draft_cover.jpg，meta 与索引都指向它", t => {
    const { base, root } = makeDraftRoot("jianying-cover-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const { plan } = makeFixture(base, root);
    const coverBytes = Buffer.from("fake-jpeg-cover");
    const result = importJianyingDraftLocal(plan, {
        cover: true, backupRoot: path.join(base, "backups"),
        renderCover: (videoPath, destPath) => { assert.ok(fs.existsSync(videoPath)); fs.writeFileSync(destPath, coverBytes); return true; },
    });
    assert.equal(result.cover, true);
    assert.deepEqual(fs.readFileSync(path.join(result.folder, "draft_cover.jpg")), coverBytes);
    const meta = JSON.parse(fs.readFileSync(path.join(result.folder, "draft_meta_info.json"), "utf8"));
    assert.equal(meta.draft_cover, "draft_cover.jpg", "草稿 meta 用剪映自己的相对封面字段");
    const index = JSON.parse(fs.readFileSync(path.join(root, "root_meta_info.json"), "utf8"));
    assert.equal(index.all_draft_store[0].draft_cover, path.join(result.folder, "draft_cover.jpg"));
});

test("一键导入：目录缺失 / 没有剪映索引 / 索引损坏都给出可读错误且不写草稿", t => {
    const { base, root } = makeDraftRoot("jianying-errors-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const { plan } = makeFixture(base, root);

    const missing = makeFixture(base, path.join(base, "not-there"));
    assert.throws(() => importJianyingDraftLocal(missing.plan, { cover: false }),
        (error: unknown) => error instanceof JianyingLocalImportError && error.code === "JIANYING_LOCAL_ROOT_MISSING");

    const plainDir = path.join(base, "plain");
    fs.mkdirSync(plainDir);
    const noIndex = makeFixture(base, plainDir);
    assert.throws(() => importJianyingDraftLocal(noIndex.plan, { cover: false }),
        (error: unknown) => error instanceof JianyingLocalImportError && error.code === "JIANYING_LOCAL_ROOT_UNRECOGNIZED");
    assert.deepEqual(fs.readdirSync(plainDir), [], "未识别目录里不留下任何东西");

    fs.writeFileSync(path.join(root, "root_meta_info.json"), "{not json", "utf8");
    assert.throws(() => importJianyingDraftLocal(plan, { cover: false }),
        (error: unknown) => error instanceof JianyingLocalImportError && error.code === "JIANYING_LOCAL_INDEX_INVALID");
    assert.equal(fs.existsSync(path.join(root, plan.draft.name)), false, "索引无效时不落草稿文件夹");
    assert.equal(fs.readFileSync(path.join(root, "root_meta_info.json"), "utf8"), "{not json", "不覆盖坏索引");
});

test("一键导入：草稿目录未填写（占位符）直接拒绝", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "jianying-placeholder-"));
    fs.writeFileSync(path.join(base, "clip.mp4"), "clip");
    try {
        const plan = makeJianyingExportPlan({
            preview: {
                draftRoot: "", revision: "b".repeat(64), totalSegments: 1, availableSegments: 1,
                missingSegments: 0, staleSegments: 0, durationMs: 500, mediaBytes: 4, captionCount: 0,
                segments: [{ index: 0, title: "第一段", included: true, stale: false, durationMs: 500, durationEstimated: false }],
                warnings: [],
            },
            segments: [{ shotIds: ["s1"], resultStorageKey: "media/one.mp4", title: "第一段",
                media: { filePath: path.join(base, "clip.mp4"), bytes: 4, storageKey: "media/one.mp4" } }],
            source, sourceHash: "src-hash", title: "占位符",
        });
        assert.throws(() => importJianyingDraftLocal(plan, { cover: false }),
            (error: unknown) => error instanceof JianyingLocalImportError && error.code === "JIANYING_LOCAL_ROOT_REQUIRED");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test("一键导入：同大小归档被换字节时保留草稿和索引，不注册错误版本", t => {
    const {base,root}=makeDraftRoot("jianying-digest-");
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const {plan,video}=makeFixture(base,root);
    const backupRoot=path.join(base,"backups");
    const first=importJianyingDraftLocal(plan,{cover:false,backupRoot});
    const index=fs.readFileSync(path.join(root,"root_meta_info.json"));
    fs.writeFileSync(plan.media[0].filePath,Buffer.alloc(video.length,1));
    assert.throws(()=>importJianyingDraftLocal(plan,{cover:false,backupRoot}), (error:unknown)=> error instanceof JianyingLocalImportError && error.code==="JIANYING_LOCAL_MEDIA_CHANGED");
    assert.deepEqual(fs.readFileSync(path.join(root,"root_meta_info.json")),index);
    assert.deepEqual(fs.readFileSync(path.join(first.folder,"materials",plan.media[0].fileName)),video);
});
