import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type { EpisodeProduction } from "@/services/backend-api";
import type { StudioEpisode } from "./use-studio-data";
import { boardData, segmentShotCardFields, StudioDetailPanel } from "./studio-detail-panel";
import { finalPreviewTimeline } from "./studio-final-preview";
import { dialogueShotLinesOf } from "./studio-utterance";

function episode(lines = 48, prefix = "") {
    const reads = { utterances: 0, subjects: 0, characters: 0, shots: 0 };
    const shots = Array.from({ length: lines }, (_, i) => ({
        id: "S" + i, story_order: i + 6, duration_frames: 48, visual: "镜头 " + i,
        ...(i % 3 === 0 ? { utterance_refs: [{ utteranceId: "U" + i }] } : {}),
        ...(i % 3 === 2 ? { dialogues: [{ speaker: "阿青", text: "镜内 " + i }] } : {}),
    }));
    const utterances = shots.map(({ id }, i) => ({ id: "U" + i, speakerSubjectId: "A", text: "原稿 " + i, start: { shotId: id } }));
    const source = {
        get utterances() { reads.utterances++; return utterances; },
        get subject_registry() { reads.subjects++; return [{ id: "A", entityRef: { id: "C" } }]; },
        get character_registry() { reads.characters++; return [{ id: "C", name: prefix + "陆沉" }]; },
        get shots() { reads.shots++; return shots; },
        segments: Array.from({ length: lines / 3 }, (_, i) => ({ id: "A" + i, shot_ids: shots.slice(i * 3, i * 3 + 3).map(sh => sh.id) })),
    };
    return { reads, source };
}

function renderBoard(source: Record<string, unknown>) {
    const production = { episodeId: "ep", revision: 1, draft: { director: { source } } } as unknown as EpisodeProduction;
    const ignore = () => {};
    const client = new QueryClient();
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
        <StudioDetailPanel tab="shots" episode={{ id: "ep" } as StudioEpisode} production={production} clipMedia={[]}
            onCompose={ignore} onExportJianying={ignore} onRescript={ignore} onOpenCanvas={ignore} onSwitchToScript={ignore} />
    </QueryClientProvider>);
    client.clear();
    return html;
}

test("分镜板按全集取镜号并保留对白优先级，切换源稿不复用旧说话人", () => {
    const { source, reads } = episode();
    const html = renderBoard(source);
    assert.equal(html.match(/data-studio-shot-line/g)?.length, 48);
    assert.ok(html.includes('title="陆沉：原稿 0"') && html.includes('title="陆沉：原稿 1"') && html.includes('title="阿青：镜内 2"'));
    assert.ok(!html.includes('title="陆沉：原稿 2"'));
    assert.deepEqual([...html.matchAll(/<b [^>]*>(\d+)<\/b>/g)].slice(0, 6).map(m => m[1]), ["1", "2", "3", "4", "5", "6"]);
    assert.deepEqual(reads, { utterances: 1, subjects: 1, characters: 1, shots: 1 });
    assert.ok(renderBoard(episode(3, "新版").source).includes("新版陆沉：原稿 0"));
});

test("192镜共享场景索引，混合场景、显式绑定及旧稿回退保持正确，换稿立即刷新", () => {
    const shots = Array.from({ length: 192 }, (_, i) => ({
        id: "S" + i, duration_frames: 48, scene_id: "NARRATIVE",
        ...(i % 3 === 0 ? { subject_usages: [{ subjectId: "SUB", presentation: "visible", referencePurpose: ["environment"], pictureBindingIds: ["B"] }] } : {}),
        ...(i % 3 === 1 ? { subject_usages: [{ subjectId: "SUB", presentation: "visible", referencePurpose: ["environment"] }] } : {}),
    }));
    const inputs = Object.fromEntries(shots.map(sh => [sh.id, { sceneAssetId: "LEGACY" }]));
    function production(prefix: string) {
        const reads = { subjects: 0, plans: 0, scenes: 0 };
        const source = {
            shots,
            segments: Array.from({ length: 64 }, (_, i) => ({ id: "SEG" + i, shot_ids: shots.slice(i * 3, i * 3 + 3).map(sh => sh.id) })),
            get subject_registry() {
                reads.subjects++;
                return [{ id: "SUB", kind: "scene", entityRef: { kind: "scene", id: "ENV" }, pictureBindings: [
                    { id: "A", assetId: "ASSET_A", provides: ["environment"], defaultFor: ["environment"] },
                    { id: "B", assetId: "ASSET_B", provides: ["environment"], defaultFor: [] },
                ] }];
            },
            get asset_plan() {
                reads.plans++;
                return [
                    { id: "ASSET_A", kind: "scene", asset_name: prefix + "庭院", entity_id: "ENV" },
                    { id: "ASSET_B", kind: "scene", asset_name: prefix + "内室", entity_id: "ENV" },
                    { id: "OLD", kind: "scene", asset_name: prefix + "旧场景", entity_id: "LEGACY" },
                ];
            },
            get scene_registry() {
                reads.scenes++;
                return [{ id: "NARRATIVE", name: "原文场次" }];
            },
        };
        return { reads, value: { episodeId: "ep", revision: 1, draft: { director: { source, shotInputs: inputs } } } as unknown as EpisodeProduction };
    }
    for (const prefix of ["初版", "新版"]) {
        const { reads, value } = production(prefix);
        const { cards } = boardData(value);
        assert.equal(cards.length, 64);
        const names = [prefix + "内室", prefix + "庭院", prefix + "旧场景"];
        for (const card of cards) {
            assert.deepEqual(card.shotViews.map(view => view.effectiveSceneName), names);
            assert.equal(card.title, names.join(" / "));
        }
        assert.deepEqual(reads, { subjects: 1, plans: 1, scenes: 1 });
    }
});

test("对白核查和成片预览均只遍历一次旧稿对白及角色表", () => {
    for (const read of [dialogueShotLinesOf, (source: Record<string, any>) => finalPreviewTimeline(source).shots.map(sh => sh.dialogue)]) {
        const { source, reads } = episode(192);
        const lines = read(source);
        assert.equal(lines.length, 192);
        assert.deepEqual(lines.slice(-3), ["原稿 189", "原稿 190", "镜内 191"]);
        assert.equal(reads.utterances, 1);
        assert.equal(reads.subjects, 1);
        assert.equal(reads.characters, 1);
    }
});

test("旧稿按 segment_id 回退保留镜头顺序，起点对白与显式引用各自去重", () => {
    const source = {
        shots: [
            { id: "S1", segment_id: "A", visual: "后院" },
            { id: "S2", segment_id: "B", utterance_refs: [{ utteranceId: "U" }, { utteranceId: "U" }] },
            { id: "S3", segment_id: "B" },
        ],
        segments: [{ id: "A" }, { id: "B", shot_ids: ["missing"] }],
        utterances: [
            { id: "U", speakerName: "陆沉", text: "跨镜", start: { shotId: "S1" } },
            { id: "U", speakerName: "阿青", text: "起点对白", start: { shotId: "S3" } },
            { text: "无编号", start: { shotId: "S3" } },
        ],
    };
    const html = renderBoard(source);
    assert.ok(html.includes("后院") && html.includes("data-studio-shot-single"));
    assert.ok(html.includes('title="陆沉：跨镜"') && html.includes('title="阿青：起点对白"'));
    assert.deepEqual(dialogueShotLinesOf(source), ["跨镜", "跨镜", "起点对白", "无编号"]);
});

test("段详情只显示一行动作，景别保留独立运镜，不把画面或视频提示词重复列出", () => {
    const shot = { visual: "窗前的剪影", action: "转身", camera: { framing: "MS", movement: "跟拍", description: " 窗前的剪影 " } };
    assert.deepEqual(segmentShotCardFields(shot, "院内", [{ speaker: "阿青", text: "谁？" }]), [
        ["景别", "中景 · 跟拍"], ["场景", "院内"], ["画面", "窗前的剪影"], ["动作", "转身"], ["对白", "阿青：谁？"],
    ]);
    const values = (s: Record<string, unknown>) => Object.fromEntries(segmentShotCardFields(s, "", []));
    assert.equal(values({ ...shot, camera: { movement: "转身", description: "低机位缓推" } }).景别, "低机位缓推");
    assert.equal(values({ ...shot, camera: { movement: "横移", description: "横移至门框" } }).景别, "横移 · 横移至门框");
    assert.equal(values({ movement: "slow   pan", camera: { description: "slow pan" } }).景别, "slow   pan");
    assert.deepEqual(values({ imagePrompt: "空站台", camera: { description: "空站台" }, videoPrompt: "先走后停" }), {
        景别: "—", 场景: "—", 画面: "空站台", 动作: "—", 对白: "无",
    });
});
