import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import express from "express";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { directorHash, projectDirector } from "../drama/director.js";
import { EpisodeProductionService } from "../drama/production.js";
import type { DramaJianyingDraftPreview } from "../drama/jianying-preflight.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";

/**
 * 端到端证明：一键导入路由与 ZIP 导出走同一套闸门（revision 409 / 放行项），
 * 放行后由服务端直接把草稿写进本机剪映草稿目录并登记 root_meta_info.json。
 */
test("POST /prod/jianying/import：409 / 放行 / 直写剪映草稿目录并登记 / 目录缺失可读报错", async t => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "jianying-import-route-"));
    const draftRoot = path.join(root, "com.lveditor.draft");
    fs.mkdirSync(draftRoot);
    fs.writeFileSync(path.join(draftRoot, "root_meta_info.json"),
        JSON.stringify({ all_draft_store: [], draft_ids: 1, root_path: draftRoot }), "utf8");

    t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const db = new BackendDatabase(path.join(root, "fixture.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "fixture", createdAt: new Date().toISOString(), isDrama: true });
    const service = new EpisodeProductionService(db, undefined, root);

    const videoPath = path.join(root, "clip.webm");
    const video = Buffer.from("real-video-bytes");
    fs.writeFileSync(videoPath, video);
    const storageKey = "video:11111111-0000-4000-8000-000000000001";
    db.upsertMediaFile({ storageKey, filePath: videoPath, mimeType: "video/webm", bytes: video.length,
        width: 1080, height: 1920, durationMs: 5000, createdAt: new Date().toISOString(), sha256: createHash("sha256").update(video).digest("hex") });

    db.createCanvasProject({ id: "canvas", title: "fixture", connections: [], nodes: [{
        id: "h3-node", type: "minimax-h3:video", title: "Clip", position: { x: 0, y: 0 }, width: 300, height: 200,
        metadata: {
            productionOwnerKind: "episode", productionOwnerId: "ep",
            segments: [
                { id: "runtime-seg-1", duration: 5, storageKey, resultStorageKey: storageKey, inputOutdated: true,
                    sourceShotId: "s1", productionClipProjection: { targetId: "seg1" } },
                { id: "runtime-seg-2", duration: 5, sourceShotId: "s2", productionClipProjection: { targetId: "seg2" } },
            ],
        },
    }] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "第 1 集", synopsis: "", canvasId: "canvas" });

    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        style_policy: "waived", style_policy_reason: "fixture",
        subject_registry: [], character_registry: [], scene_registry: [{ id: "room", name: "Room" }],
        script_scenes: [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "Fixture", beat_ids: [] }], asset_plan: [],
        utterances: [{ id: "u1", text: "你好世界台词", speakerName: "甲" }],
        shots: [
            { id: "s1", title: "镜头一", scene_id: "room", timeline_id: "main", story_order: 0, duration_frames: 120, visual: "v", camera: "static",
                utterance_refs: [{ utteranceId: "u1", textStart: 0, textEnd: 6, localStartFrame: 0, localEndFrame: 48, role: "speaker" }] },
            { id: "s2", title: "镜头二", scene_id: "room", timeline_id: "main", story_order: 1, duration_frames: 120, visual: "v", camera: "static" },
        ],
        segments: [
            { id: "seg1", timeline_id: "main", shot_ids: ["s1"], mode: "T2VA" },
            { id: "seg2", timeline_id: "main", shot_ids: ["s2"], mode: "T2VA" },
        ],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] },
    };
    const director = {
        schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" },
        source, sourceHash: directorHash(source), artifacts: [], assets: {}, modules: {},
        shotInputs: { s1: { keyframePolicy: "none" }, s2: { keyframePolicy: "none" } },
        boundaries: [], executionAuthorized: false, unresolved: [], workflow: { mediaProductionMode: "automatic" },
    };
    const draft = emptyEpisodeProduction();
    (draft as any).director = director;
    projectDirector(draft as any);
    draft.clipGroups = draft.clipGroups.map(group => group.id === "seg1"
        ? { ...group, nodeId: "h3-node", segmentId: "runtime-seg-1", inputOutdated: true }
        : { ...group, nodeId: "h3-node", segmentId: "runtime-seg-2" });
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("ep", 7, JSON.stringify(draft), null, 0, new Date().toISOString());

    const app = express();
    app.use(express.json());
    registerDramaProductionRoutes(app, service);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as any).port}/drama/episodes/ep/production/jianying`;

    const preRes = await fetch(`${base}/preflight`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ draftRoot, captions: true }) });
    assert.equal(preRes.status, 200);
    const { preview } = await preRes.json() as { preview: DramaJianyingDraftPreview };
    assert.equal(preview.availableSegments, 1);
    assert.equal(preview.missingSegments, 1, "seg2 无结果");
    assert.equal(preview.staleSegments, 1, "seg1 旧版本");

    const post = (body: unknown, form = false) => fetch(`${base}/import`, {
        method: "POST",
        headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
        body: form ? String(body) : JSON.stringify(body),
    });

    // 1) revision 不一致 ⇒ 409 防篡改，且不在剪映草稿目录里留下任何东西。
    const conflict = await post({ draftRoot, captions: true, revision: "tampered", allowIncomplete: true, allowStale: true });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json() as { code: string }).code, "JIANYING_REVISION_CONFLICT");
    assert.deepEqual(fs.readdirSync(draftRoot), ["root_meta_info.json"], "被拒绝的导入不写草稿");

    // 2) revision 正确但未放行 ⇒ 400，不静默跳过不可导出/旧版本段。
    const blocked = await post({ draftRoot, captions: true, revision: preview.revision });
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json() as { code: string }).code, "JIANYING_INCOMPLETE_BLOCKED");
    assert.deepEqual(fs.readdirSync(draftRoot), ["root_meta_info.json"]);

    // 3) 放行后一键导入 ⇒ JSON 回执；草稿文件 + materials 直接落在剪映草稿目录里。
    const imported = await post({ draftRoot, captions: true, revision: preview.revision, allowIncomplete: true, allowStale: true });
    assert.equal(imported.status, 200);
    const body = await imported.json() as { ok: boolean; result: {
        name: string; folder: string; draftId: string; clips: number; captions: number;
        mediaBytes: number; cover: boolean; registered: boolean; replacedExisting: boolean; deliveryVersion:number; deliveryId:string; manifest:{deliveryId:string}; warnings: string[];
    } };
    assert.equal(body.ok, true);
    const result = body.result;
    assert.equal(result.name, "第 1 集-剪映草稿-交付01");
    assert.equal(result.deliveryVersion,1);
    assert.ok(result.deliveryId);
    assert.equal(result.manifest.deliveryId,result.deliveryId);
    const historyResponse=await fetch(`${base}/deliveries`);
    assert.equal(historyResponse.status,200);
    const history=await historyResponse.json() as {deliveries:Array<{deliveryId:string;mode:string;status:string;details:{name:string;draftId:string;deliveryVersion:number}}>};
    const delivery=history.deliveries.find(row=>row.deliveryId===result.deliveryId)!;
    assert.equal(delivery.mode,"local_import");
    assert.equal(delivery.status,"exported");
    assert.equal(delivery.details.name,result.name);
    assert.equal(delivery.details.draftId,result.draftId);
    assert.equal(delivery.details.deliveryVersion,1);
    const saved=await fetch(`${base}/deliveries/${result.deliveryId}`);
    assert.equal(saved.status,200);
    assert.deepEqual((await saved.json() as {manifest:unknown}).manifest,result.manifest);
    assert.equal(result.folder, path.join(draftRoot, result.name));
    assert.equal(result.clips, 1, "只导出可用的 seg1");
    assert.equal(result.captions, 1);
    assert.equal(result.mediaBytes, video.length);
    assert.equal(result.registered, true);
    assert.equal(result.replacedExisting, false);
    assert.equal(typeof result.cover, "boolean");
    const folder = result.folder;
    for (const file of ["draft_content.json", "draft_info.json", "draft_meta_info.json", "台词字幕.srt"]) {
        assert.equal(fs.existsSync(path.join(folder, file)), true, `草稿文件夹缺少 ${file}`);
    }
    assert.equal(fs.existsSync(path.join(folder, "apply-draft-root.mjs")), false, "直写不需要占位符替换脚本");
    const content = JSON.parse(fs.readFileSync(path.join(folder, "draft_content.json"), "utf8"));
    assert.equal(content.materials.videos.length, 1);
    assert.deepEqual(content.canvas_config, { width: 1080, height: 1920, ratio: "original" });
    const exportedFile = content.materials.videos[0].path.split(/[\\/]/).at(-1);
    assert.match(exportedFile, /\.webm$/, "opaque archive keys must preserve the registered video container");
    assert.equal(content.materials.videos[0].path, path.join(folder, "materials", exportedFile),
        "草稿素材路径直接指向剪映目录里的文件");
    assert.deepEqual(fs.readFileSync(path.join(folder, "materials", exportedFile)), video);
    assert.match(fs.readFileSync(path.join(folder, "台词字幕.srt"), "utf8"), /你好世界台词/);

    // 4) 登记进 root_meta_info.json：剪映草稿列表能直接看到这条草稿。
    const index = JSON.parse(fs.readFileSync(path.join(draftRoot, "root_meta_info.json"), "utf8"));
    assert.equal(index.all_draft_store.length, 1);
    const entry = index.all_draft_store[0];
    const meta = JSON.parse(fs.readFileSync(path.join(folder, "draft_meta_info.json"), "utf8"));
    assert.equal(entry.draft_name, result.name);
    assert.equal(entry.draft_fold_path, folder);
    assert.equal(entry.draft_id, meta.draft_id);
    assert.equal(entry.draft_json_file, path.join(folder, "draft_content.json"));
    assert.equal(entry.tm_duration, 5_000_000);
    assert.equal(entry.draft_timeline_materials_size, video.length);

    // 5) 表单 POST 同样可用（对齐 ZIP 导出：本机路径走 POST body，不进访问日志 query）。
    const formRes = await post(new URLSearchParams({ draftRoot, captions: "true", revision: preview.revision,
        allowIncomplete: "true", allowStale: "true" }).toString(), true);
    assert.equal(formRes.status, 200);
    const formBody = await formRes.json() as { result: { replacedExisting: boolean; name:string; folder:string; draftId:string; deliveryVersion:number }};
    assert.equal(formBody.result.replacedExisting,false,"同集重复导入不得替换已有精剪草稿");
    assert.equal(formBody.result.deliveryVersion,2);
    assert.notEqual(formBody.result.folder,folder);
    assert.notEqual(formBody.result.draftId,result.draftId);
    assert.equal(formBody.result.name,"第 1 集-剪映草稿-交付02");
    assert.deepEqual(fs.readFileSync(path.join(folder,"materials",exportedFile)),video);
    assert.deepEqual(fs.readFileSync(path.join(formBody.result.folder,"materials",exportedFile)),video);
    const reIndex = JSON.parse(fs.readFileSync(path.join(draftRoot,"root_meta_info.json"),"utf8"));
    assert.deepEqual(reIndex.all_draft_store.slice(1),index.all_draft_store,"已有草稿索引原样保留");

    // 6) 本机路径不存在 ⇒ 可读错误码（不是 500），也不写任何文件。
    //    revision 指纹包含草稿目录，所以先对这个路径跑一次预检拿到它自己的 revision。
    const missingRoot = path.join(root, "not-there");
    const missingPre = await fetch(`${base}/preflight`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ draftRoot: missingRoot, captions: true }) });
    const { preview: missingPreview } = await missingPre.json() as { preview: DramaJianyingDraftPreview };
    const missing = await post({ draftRoot: missingRoot, captions: true, revision: missingPreview.revision, allowIncomplete: true, allowStale: true });
    assert.equal(missing.status, 400);
    const missingBody = await missing.json() as { ok: boolean; code: string; error: string };
    assert.equal(missingBody.ok, false);
    assert.equal(missingBody.code, "JIANYING_LOCAL_ROOT_MISSING");
    assert.match(missingBody.error, /找不到剪映草稿目录/);
});