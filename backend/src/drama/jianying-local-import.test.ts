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
    assert.equal(result.name, plan.draft.name + "-交付01");
    assert.equal(result.deliveryVersion, 1);
    assert.equal(result.folder, path.join(root, result.name));
    assert.equal(result.clips, 1);
    assert.equal(result.captions, 1);
    assert.equal(result.mediaBytes, video.length);
    assert.equal(result.registered, true);
    assert.equal(result.replacedExisting, false);
    assert.equal(result.cover, false);
    assert.ok(result.warnings.includes("部分视频与草稿画幅不同，导入后请核对画面构图"), "预检警告随结果带出");

    const folder = result.folder;
    // 直接落盘不需要 ZIP 专用文件（手动解压说明 / 占位符替换脚本）。
    for (const file of ["draft_content.json", "draft_info.json", "draft_meta_info.json", "台词字幕.srt"]) {
        assert.ok(fs.existsSync(path.join(folder, file)), `缺少 ${file}`);
    }
    assert.equal(fs.existsSync(path.join(folder, "apply-draft-root.mjs")), false);
    assert.equal(fs.existsSync(path.join(folder, "导入说明.txt")), false);

    const content = JSON.parse(fs.readFileSync(path.join(folder, "draft_content.json"), "utf8"));
    const mediaName = plan.media[0].fileName;
    assert.equal(content.materials.videos.length, 1);
    assert.equal(content.name, result.name);
    assert.equal(content.id, result.draftId);
    assert.equal(result.mediaSha256ByFileName[mediaName], plan.media[0].sha256);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder,"draft_info.json"),"utf8")),content);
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
    assert.equal(entry.draft_name, result.name);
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

test("一键导入：同一集再次导入创建独立新版，精剪工程、字幕、媒体及索引原样保留", t => {
    const { base, root } = makeDraftRoot("jianying-reimport-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const backupRoot = path.join(base, "backups");
    const first = makeFixture(base, root);
    const firstResult = importJianyingDraftLocal(first.plan, { cover: false, backupRoot });
    const oldContentFile=path.join(firstResult.folder,"draft_content.json");
    const oldContent=JSON.parse(fs.readFileSync(oldContentFile,"utf8"));
    oldContent.tracks[0].segments[0].volume=0.25;
    oldContent.keyframes.videos.push({manualEdit:true});
    fs.writeFileSync(oldContentFile,JSON.stringify(oldContent));
    fs.writeFileSync(path.join(firstResult.folder,"用户改动.txt"),"keep me");
    const oldBytes=fs.readFileSync(oldContentFile);
    const oldIndex=JSON.parse(fs.readFileSync(path.join(root,"root_meta_info.json"),"utf8"));

    // Reuse exactly the same generated plan: no mutation, no reused draft ID.
    const originalPlan=JSON.stringify(first.plan);
    const secondResult = importJianyingDraftLocal(first.plan, { cover: false, backupRoot, now: new Date(2026, 11, 25, 1, 2, 3) });
    assert.equal(JSON.stringify(first.plan),originalPlan);
    assert.equal(secondResult.name, first.plan.draft.name+"-交付02");
    assert.equal(secondResult.deliveryVersion,2);
    assert.equal(secondResult.replacedExisting, false);
    assert.equal(secondResult.backupFolder,undefined);
    assert.notEqual(firstResult.draftId,secondResult.draftId);
    assert.notEqual(firstResult.folder,secondResult.folder);
    assert.equal(fs.readFileSync(path.join(firstResult.folder,"用户改动.txt"),"utf8"),"keep me");
    assert.deepEqual(fs.readFileSync(oldContentFile),oldBytes);
    assert.equal(fs.existsSync(path.join(secondResult.folder,"用户改动.txt")),false);
    const index = JSON.parse(fs.readFileSync(path.join(root,"root_meta_info.json"),"utf8"));
    assert.deepEqual(index.all_draft_store.slice(1),oldIndex.all_draft_store);
    const meta=JSON.parse(fs.readFileSync(path.join(secondResult.folder,"draft_meta_info.json"),"utf8"));
    const content=JSON.parse(fs.readFileSync(path.join(secondResult.folder,"draft_content.json"),"utf8"));
    assert.equal(meta.draft_id,secondResult.draftId);
    assert.equal(content.id,secondResult.draftId);
    assert.equal(index.all_draft_store[0].draft_id,secondResult.draftId);
    assert.equal(content.materials.videos[0].path,path.join(secondResult.folder,"materials",first.plan.media[0].fileName));
    assert.deepEqual(fs.readFileSync(content.materials.videos[0].path),first.video);
    assert.deepEqual(fs.readFileSync(path.join(firstResult.folder,"materials",first.plan.media[0].fileName)),first.video);
    assert.equal(fs.readdirSync(backupRoot).filter(name=>name.endsWith(".bak")).length,2);
});

test("一键导入：旧同名精剪/孤儿目录/滞后索引里的交付版本均不得覆盖", t=>{
    const {base,root}=makeDraftRoot("jianying-collision-");
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const {plan}=makeFixture(base,root);
    for(const name of [plan.draft.name,plan.draft.name+"-交付03"]){
        fs.mkdirSync(path.join(root,name));
        fs.writeFileSync(path.join(root,name,"用户精剪.txt"),"keep");
    }
    const indexFile=path.join(root,"root_meta_info.json");
    const index=JSON.parse(fs.readFileSync(indexFile,"utf8"));
    index.all_draft_store.push({draft_fold_path:path.join(root,plan.draft.name+"-交付07").replace(/\\/g,"/"),draft_id:"STALE"});
    fs.writeFileSync(indexFile,JSON.stringify(index));
    const result=importJianyingDraftLocal(plan,{cover:false,backupRoot:path.join(base,"backups")});
    assert.equal(result.deliveryVersion,8);
    assert.equal(fs.readFileSync(path.join(root,plan.draft.name,"用户精剪.txt"),"utf8"),"keep");
    assert.equal(fs.readFileSync(path.join(root,plan.draft.name+"-交付03","用户精剪.txt"),"utf8"),"keep");
    assert.deepEqual(JSON.parse(fs.readFileSync(indexFile,"utf8")).all_draft_store.slice(1),index.all_draft_store);
});

test("一键导入：并发请求独占保护；索引被剪映刷新时保留外部更改并回滚仅新目录",t=>{
    const {base,root}=makeDraftRoot("jianying-concurrent-");
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const {plan}=makeFixture(base,root);
    const backupRoot=path.join(base,"backups");
    const original=importJianyingDraftLocal(plan,{cover:false,backupRoot});
    const indexFile=path.join(root,"root_meta_info.json");
    const index=JSON.parse(fs.readFileSync(indexFile,"utf8"));
    const externalIndex=JSON.stringify({...index,addedWhileImporting:true});
    assert.throws(()=>importJianyingDraftLocal(plan,{backupRoot,renderCover:()=>{
        assert.throws(()=>importJianyingDraftLocal(plan,{cover:false,backupRoot}),(e:unknown)=>e instanceof JianyingLocalImportError&&e.code==="JIANYING_LOCAL_BUSY");
        fs.writeFileSync(indexFile,externalIndex);
        return false;
    }}),(e:unknown)=>e instanceof JianyingLocalImportError&&e.code==="JIANYING_LOCAL_INDEX_CHANGED");
    assert.equal(fs.readFileSync(indexFile,"utf8"),externalIndex);
    assert.equal(fs.existsSync(original.folder),true);
    assert.deepEqual(fs.readdirSync(root).sort(),[original.name,"root_meta_info.json"].sort());
    const retried=importJianyingDraftLocal(plan,{cover:false,backupRoot});
    assert.equal(retried.deliveryVersion,2,"失败后重新导入可直接重试");
});

test("一键导入：索引备份失败不登记新草稿，也不影响旧精剪",t=>{
    const {base,root}=makeDraftRoot("jianying-backup-fail-");
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const {plan}=makeFixture(base,root);
    const original=importJianyingDraftLocal(plan,{cover:false,backupRoot:path.join(base,"backups")});
    const badBackup=path.join(base,"not-dir");fs.writeFileSync(badBackup,"data");
    const indexFile=path.join(root,"root_meta_info.json");
    const before=fs.readFileSync(indexFile);
    assert.throws(()=>importJianyingDraftLocal(plan,{cover:false,backupRoot:badBackup}),JianyingLocalImportError);
    assert.deepEqual(fs.readFileSync(indexFile),before);
    assert.deepEqual(fs.readdirSync(root).sort(),[original.name,"root_meta_info.json"].sort());
});

test("一键导入：封面读取已复制素材，登记前发现同大小篡改即退出，不触碰原归档",t=>{
    const {base,root}=makeDraftRoot("jianying-cover-mutated-");
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const {plan,video}=makeFixture(base,root);
    const indexBefore=fs.readFileSync(path.join(root,"root_meta_info.json"));
    assert.throws(()=>importJianyingDraftLocal(plan,{backupRoot:path.join(base,"backups"),renderCover:(copied)=>{
        assert.notEqual(copied,plan.media[0].filePath);
        fs.writeFileSync(copied,Buffer.alloc(video.length,4));
        return false;
    }}),(e:unknown)=>e instanceof JianyingLocalImportError&&e.code==="JIANYING_LOCAL_MEDIA_CHANGED");
    assert.deepEqual(fs.readFileSync(plan.media[0].filePath),video);
    assert.deepEqual(fs.readFileSync(path.join(root,"root_meta_info.json")),indexBefore);
    assert.deepEqual(fs.readdirSync(root),["root_meta_info.json"]);
});

test("一键导入：遗留或无法确认身份的导入锁不自动删除或抢占",t=>{
    const {base,root}=makeDraftRoot("jianying-stale-lock-");
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const {plan}=makeFixture(base,root);
    const index=fs.readFileSync(path.join(root,"root_meta_info.json"));
    const lock=path.join(root,".infinite-canvas-jianying-import.lock");
    fs.writeFileSync(lock,"unknown owner");
    assert.throws(()=>importJianyingDraftLocal(plan,{cover:false,backupRoot:path.join(base,"backups")}),
        (e:unknown)=>e instanceof JianyingLocalImportError&&e.code==="JIANYING_LOCAL_BUSY");
    assert.equal(fs.readFileSync(lock,"utf8"),"unknown owner");
    assert.deepEqual(fs.readFileSync(path.join(root,"root_meta_info.json")),index);
    assert.deepEqual(fs.readdirSync(root).sort(),[".infinite-canvas-jianying-import.lock","root_meta_info.json"]);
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
