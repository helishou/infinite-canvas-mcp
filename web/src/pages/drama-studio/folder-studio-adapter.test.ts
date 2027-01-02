import test from "node:test";
import assert from "node:assert/strict";
import { folderStudioEpisodes, folderStudioAssets, folderStudioProduction, folderStudioClipMedia } from "./folder-studio-adapter";
import { finalClipSlots, playablePreviewClip } from "./studio-final-preview";
import type { FolderSnapshot } from "@/services/folder-project-api";

const snapshot = {
    sessionId: "s", directory: "F:\\demo", revision: "r",
    project: { id: "demo", title: "Demo", episodes: ["ep1", "ep2"] },
    assets: {
        hero: { id: "hero", name: "主角", kind: "character", defaultLook: "main", looks: { main: { portrait: "p.webp" } } },
        room: { id: "room", name: "房间", kind: "scene", defaultLook: "main", looks: { main: { main: "r.webp" } } },
    },
    episodes: {
        ep1: {
            id: "ep1", title: "第一集", scenes: ["sc1"], script: "开场",
            sceneRecords: { sc1: { id: "sc1", shots: [{ id: "s1", duration: 4, visual: "镜头" }], clips: [{ id: "c1", shotIds: ["s1"] }] } },
            prompts: { c1: "提示词" }, selections: { c1: { file: "media/videos/a.mp4", sha256: "a".repeat(64) } },
        },
        ep2: { id: "ep2", title: "第二集", scenes: [], script: "", sceneRecords: {}, prompts: {}, selections: {} },
    },
    references: [{ episodeId: "ep1", sceneId: "sc1", clipId: "c1", references: [{
        picture: 1, assetId: "room", name: "房间", lookId: "main", purpose: "environment",
        file: "assets/scenes/room/r.webp", sha256: "c".repeat(64),
    }], warnings: [], issues: [] }], files: [
        { file: "story/chapters/000001-ch1.md", text: "开场：今天跟着幸福村走一天", sha256: "d".repeat(64) },
    ],
    media: [
        { file: "assets/characters/hero/p.webp", sha256: "b".repeat(64) },
        { file: "assets/scenes/room/r.webp", sha256: "c".repeat(64) },
        { file: "media/videos/a.mp4", sha256: "a".repeat(64) },
    ],
} as unknown as FolderSnapshot;

test("folder adapter derives original studio view model from formal files only", () => {
    const episodes = folderStudioEpisodes(snapshot);
    assert.equal(episodes.length, 2);
    assert.equal(episodes[0].no, 1);
    assert.equal(episodes[0].segmentCount, 1);
    assert.equal(episodes[0].videoReady, 1);
    assert.equal(episodes[0].promptReady, 1);
    assert.equal(episodes[0].canvasId, null);
    assert.equal(episodes[0].status, "已完成");
    assert.equal(episodes[1].status, "待生成");
    // 原文对照必须取 story/chapters 的正式章节正文，不能拿分场 script.md 充数。
    assert.equal(episodes[0].sourceChapters?.[0]?.body, "开场：今天跟着幸福村走一天");
    assert.equal(episodes[0].fullPlot, "开场");
    assert.notEqual(episodes[0].fullPlot, episodes[0].sourceChapters?.[0]?.body);

    const assets = folderStudioAssets(snapshot);
    assert.equal(assets.length, 2);
    assert.equal(assets[0].title, "主角");
    assert.equal(assets[0].images?.length, 1);

    const production = folderStudioProduction(snapshot, "ep1");
    assert.equal(production.draft.shots?.length, 1);
    assert.equal((production.draft.shots as any[])[0].duration_frames, 96);
    assert.equal((production.draft.director as any).source.segments[0].shot_ids[0], "s1");
    assert.equal(production.draft.clipGroups?.length, 1);
    assert.equal((production.draft.clipGroups as any[])[0].segmentId, "c1");
    const clipMedia = folderStudioClipMedia(snapshot, "ep1");
    assert.equal(clipMedia.length, 1);
    assert.equal(clipMedia[0].prompt, "提示词");
    assert.equal(clipMedia[0].duration, 4);
    assert.ok(clipMedia[0].folderVideoUrl?.includes("/folder-projects/"));
    assert.equal(clipMedia[0].referenceBindings?.length, 1);
    assert.equal((clipMedia[0].referenceBindings as any[])[0].name, "房间");
    assert.equal(folderStudioClipMedia(snapshot, "ep2").length, 0);
    // 审片与交付用 storageKey 的 "video:" 前缀识别可用选片，不能用文件路径直接塞进原版管线。
    const slots = finalClipSlots((production.draft.director as any).source, clipMedia as any, production.draft.clipGroups);
    assert.equal(slots.length, 1);
    assert.ok(slots[0]);
    assert.equal(playablePreviewClip(slots[0]!), true);
    assert.equal((slots[0] as unknown as typeof clipMedia[0]).folderVideoUrl, clipMedia[0].folderVideoUrl);
    // 提示词/参考改动后，历史选片必须显示「输入有变化」，不能仍冒充当前版本。
    const stale = folderStudioClipMedia(snapshot, "ep1", { c1: true });
    assert.equal(stale[0].inputOutdated, true);
    assert.equal(stale[0].outputState, "outdated");
    assert.equal(clipMedia[0].inputOutdated, false);
    assert.equal(clipMedia[0].outputState, "unverified");
});

test("file studio agrees with canvas episode order and never calls a legacy selected video verified", () => {
    const next = structuredClone(snapshot);
    const ep = next.episodes.ep1;
    ep.scenes = ["second","sc1"];
    ep.sceneRecords.second = {id:"second",shots:[{id:"s2",duration:6}],clips:[{id:"c2",shotIds:["s2"]}]};
    ep.prompts.c2 = "Second";
    assert.deepEqual(folderStudioClipMedia(next,"ep1").map(c=>c.id),["c2","c1"]);
    assert.deepEqual((folderStudioProduction(next,"ep1").draft.clipGroups as any[]).map(c=>[c.id,c.segmentNo]),[["c2",1],["c1",2]]);
    assert.equal(folderStudioClipMedia(next,"ep1")[1].outputState,"unverified");
});

test("folder adapter carries rational FPS and preserves canonical seconds independently of projected frames",()=>{
    for(const [num,den] of [[24,1],[25,1],[30,1],[24000,1001]]){
        const folder=structuredClone(snapshot),ep=folder.episodes.ep1 as any;
        ep.fps_num=num;ep.fps_den=den;
        ep.sceneRecords.sc1.shots[0].duration=4.123;
        const production=folderStudioProduction(folder,"ep1");
        const source=(production.draft as any).director.source;
        assert.equal(source.fps_num,num);assert.equal(source.fps_den,den);
        assert.equal(source.durationAuthority,"seconds");
        assert.equal(source.shots[0].duration_seconds,4.123);
        assert.equal(source.shots[0].duration_frames,Math.round(4.123*num/den));
        assert.equal(folderStudioClipMedia(folder,"ep1")[0].duration,4.123);
        assert.equal(ep.sceneRecords.sc1.shots[0].duration,4.123);
    }
});

test("inserting a new file episode with explicit original text does not borrow or shift legacy chapters",()=>{
    const next=structuredClone(snapshot);
    next.project.episodes.unshift("new");
    next.episodes.new={id:"new",title:"插入新集",sourceText:"新的正式原文",sourceFormat:"script",script:"",scenes:[],sceneRecords:{},prompts:{},selections:{}};
    const rows=folderStudioEpisodes(next);
    assert.equal(rows[0].sourceChapters?.[0].body,"新的正式原文");
    assert.equal(rows[0].sourceFormat,"script");
    assert.equal(rows[1].sourceChapters?.[0].body,"开场：今天跟着幸福村走一天");
    assert.equal(rows[1].id,"ep1");
    assert.equal(rows[1].no,2);
});

test("explicit chapter ownership survives reordered episodes and refuses unknown migrated sources",()=>{
    const next=structuredClone(snapshot),ep=next.episodes.ep1;
    const chapter={file:"story/chapters/000008-ch8.md",text:"第八章编辑后的原文",sha256:"e".repeat(64)};
    next.files.push(chapter);ep.sourceChapterFiles=[{file:chapter.file,no:8,title:"第八章",sourceFormat:"script"}];
    next.episodes.ep2.legacyEpisodeId="old-2";next.project.episodes.reverse();
    const rows=folderStudioEpisodes(next);
    assert.deepEqual(rows[0].sourceChapters,[]);
    assert.deepEqual(rows[1].sourceChapters,[{id:chapter.file,no:8,title:"第八章",body:chapter.text,sourceFormat:"script"}]);
    assert.equal(rows[1].sourceFormat,"script");
});


test("folder segment archive affects the original list only, retaining the actual selected video and all episode counts",()=>{
    const next=structuredClone(snapshot);
    next.episodes.ep1.sceneRecords.sc1.clips[0].archived=true;
    next.episodes.ep1.sceneRecords.sc1.clips[0].archivedAt="2027-01-01";
    next.episodes.ep1.sceneRecords.sc1.clips[0].inputLocked=true;next.episodes.ep1.sceneRecords.sc1.clips[0].inputLockedAt="2027-01-02";
    const clip=folderStudioClipMedia(next,"ep1")[0];
    assert.equal(clip.inputLocked,true);assert.equal(clip.inputLockedAt,"2027-01-02");
    assert.equal(clip.archived,true);assert.equal(clip.archivedAt,"2027-01-01");
    assert.equal(clip.storageKey,"video:media/videos/a.mp4");
    assert.equal(clip.inputOutdated,false);
    assert.equal(folderStudioEpisodes(next)[0].videoReady,1);
    assert.equal(folderStudioProduction(next,"ep1").draft.clipGroups?.length,1);
});

test("formal episode archive maps to completed read-only Studio while retaining the real selection count",()=>{
    const next=structuredClone(snapshot);next.episodes.ep1.archivedAt="2027-01-02T00:00:00Z";
    const ep=folderStudioEpisodes(next)[0];
    assert.equal(ep.archived,true);assert.equal(ep.status,"已完成");assert.equal(ep.progress,4);
    assert.equal(ep.videoReady,1);assert.equal(folderStudioProduction(next,"ep1").archivedAt,next.episodes.ep1.archivedAt);
    assert.equal(folderStudioClipMedia(next,"ep1")[0].storageKey,"video:media/videos/a.mp4");
});
