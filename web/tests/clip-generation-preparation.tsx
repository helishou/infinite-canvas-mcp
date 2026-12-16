import React from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { createBrowserRouter, createMemoryRouter, Link, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/styles/globals.css";

const id = "clip-generation-preparation", owner = { kind: "canvas", id } as const;
const scenario = new URLSearchParams(location.search).get("case") || "normal";
const prompt = `summary:\n孩子在窗边观察。${scenario}\nnon_diegetic_music:\nN/A`;
const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prompt))), b => b.toString(16).padStart(2, "0")).join("");
const engine = { runtimeId: "fixture", compilerHash: "fixture", commit: "a".repeat(40), patchVersion: "fixture", version: "fixture" };
const source: any = { version: 2, prompt_assembly: { version: 2 }, brief: "只核对中文制作内容", fps_num: 24, fps_den: 1,
    script_scenes: [{ id: "SCENE", title: "室内", text: "孩子看向窗外。" }], subject_registry: [], asset_plan: [], character_registry: [], scene_registry: [], utterances: [],
    ledger: { contract_version: 2, facts: [], timelines: [], events: [], initial: [] },
    shots: [{ id: "S1", story_order: 0, source_scene_id: "SCENE", timeline_id: "T", duration_frames: 96, title: "窗边观察", visual: "孩子扶着窗沿，听见外面动静后抬头。", camera: { framing: "CU", editorial_reason: "看清反应" }, subject_usages: [], keyframes: [], utterance_refs: [] }],
    segments: [{ id: "C1", shot_ids: ["S1"], mode: "Ref2VA" }] };
const params = new URLSearchParams(location.search);
const dark = params.get("theme") === "dark";
document.documentElement.classList.toggle("dark", dark);
if (params.has("workspace")) {
    source.subject_registry = [{ id: "SUB", entityRef: { kind: "character", id: "CHAR" }, display_name: "小舟" }];
    source.character_registry = [{ id: "CHAR", name: "小舟" }];
    source.script_scenes[0].blocks = [{ id: "B", kind: "action", text: "小舟轻轻推开木窗，越过窗台望见庭院里纷纷扬扬的大雪。" }];
    source.shots = Array.from({ length: 12 }, (_, i) => ({
        ...source.shots[0], id: "S" + (i + 1), story_order: i,
        title: ["小舟轻轻推开窗户", "雪落在窗框上", "庭院积雪里的脚印", "灯火渐近"][i % 4],
        subject_usages: [{ subjectId: "SUB", presentation: "visible", localStartFrame: 0, localEndFrame: 96 }],
    }));
    source.segments = Array.from({ length: 6 }, (_, i) => ({
        ...source.segments[0], id: "C" + (i + 1), shot_ids: ["S" + (i * 2 + 1), "S" + (i * 2 + 2)],
        summary: "小舟抬头望向窗外，目送灯火靠近。", overall_soundscape: "近处木窗吱呀，远处有脚步声。",
        motion_profile: { subject: "小舟", movement: { direction: "朝向窗外", reference: { frame: "首帧", id: "SAMPLE_LONG_NESTED_REFERENCE_1234567890" } }, camera: "固定镜头" },
    }));
    source.ledger = { contract_version: 2, timelines: [{ id: "T", display_name: "主时间线" }],
        facts: [{ id: "F", object_kind: "character", object_id: "CHAR", display_name: "窗户状态", allowed_values: ["closed", "open"], value_descriptions: { closed: "窗户关闭", open: "推开窗户" } }],
        initial: [{ timeline_id: "T", fact_id: "F", value: "closed" }],
        events: [{ id: "EV", timeline_id: "T", fact_id: "F", shot_id: "S1", local_frame: 24, before: "closed", after: "open", reason: "小舟推开窗户。", source_anchor: { block_id: "B" } }],
        coverage: [], requirements: [],
    };
}
const director: any = { schemaVersion: 1, source, sourceHash: hash, engine, assets: {}, shotInputs: {}, boundaries: [], modules: {}, unresolved: [], workflow: {},
    artifacts: [{ id: "A1", kind: "h3", targetId: "C1", prompt, sha256: hash, sourceHash: hash, status: "ready", references: [], receipt: { sourceHash: hash, promptHash: hash, engine } }] };
const production: any = { episodeId: id, revision: 1, publishedVersion: 0, published: null, updatedAt: "", draft: { director, scenes: [], shots: [], keyframes: {}, keyframeReviews: {}, clipGroups: [], legacyImports: [], settings: { mode: "manual", reviewPolicy: { mode: "manual", shared: "manual", scene: "manual" }, imageModels: {}, imageModelsByKind: {}, h3Models: {} } } };
if (params.has("workspace")) production.draft.settings.productionStage = { current: "shots", done: ["script", "assets"] };
const segment: any = { id: "RUNTIME", prompt: scenario === "manual" ? "My hand-edited prompt" : prompt, status: "idle", duration: 4, productionClipProjection: { targetId: "C1", promptHash: hash } };
const project: any = { id, title: "编译产物直接生成", revision: 1, nodes: [{ id: "H3", title: "室内", type: "minimax-h3", position: { x: 0, y: 0 }, width: 500, height: 500, metadata: { productionOwnerKind: "canvas", productionOwnerId: id, segments: [segment] } }], connections: [], viewport: { x: 0, y: 0, k: 1 }, createdAt: "", updatedAt: "", chatSessions: [] };
const events: unknown[] = [];
const record = (event: unknown) => { events.push(event); (window as any).__preparationEvents = events; };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// No request leaves this fixture. In particular no model or media generation is submitted.
window.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.origin);
    const path = url.pathname;
    if (path.endsWith("/camera-library/moves")) return response({ ok: true, available: false, moves: [], categories: [] });
    if (path.endsWith("/translation/text")) {
        const request = JSON.parse(String(init?.body)); record({ translation: request });
        return response({ ok: true, translations: request.items.map((item: any) => ({ id: item.id, sourceHash: item.id, translatedText: item.text, cached: false })) });
    }
    if (path.endsWith("/ops")) {
        const request = JSON.parse(String(init?.body)); record({ ops: request });
        for (const op of request.ops || request.operations || []) if (op.type === "update_h3_segment") Object.assign(segment, op.patch);
        project.revision++;
        return response({ ok: true, revision: project.revision, project });
    }
    if (path.endsWith("/production/runs") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)); record({ run: request, prompt: segment.prompt });
        return response({ ok: true, run: { ...request, status: "completed", submitted: [], items: [], tasks: [], targets: request.targets, updatedAt: "" } });
    }
    if (path.endsWith("/production/readiness")) return response({ ok: true, readiness: { revision: 1, publishedVersion: 0, source: "draft", targets: params.has("workspace") ? source.segments.map((item: any, i: number) => ({ id: "segment:" + item.id, kind: "segment", targetId: item.id, title: "Clip " + (i + 1), status: i < 2 ? "ready" : "blocked", warnings: [], blockers: [] })) : [], modules: {}, unresolved: [], nextAction: "人工制作" } });
    if (path.endsWith("/production/batches")) return response({ ok: true, runs: [] });
    if (path.endsWith("/production/continuity")) return response({ ok: true, continuity: { status: "missing", items: [], total: 0, nextCursor: null, diagnostics: { total: 0, blocked: 0, unresolved: 0 } } });
    if (path.endsWith("/production")) return response({ ok: true, production: url.searchParams.has("view") ? { workbench: {} } : production });
    if (path.endsWith("/production-context")) return response({ ok: true, context: { role: "ordinary", canvasId: id, owner } });
    if (path.endsWith("/drama")) return response({ ok: true, episode: null, drama: null });
    if (path.endsWith(`/canvas/projects/${id}`)) return response({ ok: true, project });
    if (path.endsWith("/canvas/projects")) return response({ ok: true, projects: [project] });
    return response({ ok: true, settings: {}, tasks: [], models: [], workflows: [], pending: [], updates: [], runs: [], versions: [], sources: [] });
};
window.EventSource = class { close() {} addEventListener() {} removeEventListener() {} } as unknown as typeof EventSource;
const { ProductionEditor } = await import("../src/pages/drama/production");
const { useBackendStore } = await import("../src/stores/use-backend-store"); useBackendStore.setState({ connected: true, checking: false });
const { default: i18n } = await import("../src/i18n"); await i18n.changeLanguage(params.get("lang") || "zh-CN");
const { getAntThemeConfig } = await import("../src/lib/app-theme");
const { default: UserLayout } = await import("../src/layouts/user-layout");
const entry = "/director/" + id + "?workspace=" + (params.get("workspace") || "shots");
const workbench = { path: "*", element: <UserLayout><ProductionEditor owner={owner} /></UserLayout> };
const router = params.has("browserHistory") ? createBrowserRouter([
    { path: location.pathname, element: <Link to={entry}>打开制作台</Link> }, workbench,
]) : createMemoryRouter([workbench], { initialEntries: [entry] });
createRoot(document.getElementById("root")!).render(<ConfigProvider theme={getAntThemeConfig(dark)}><App><QueryClientProvider client={new QueryClient()}><RouterProvider router={router} /></QueryClientProvider></App></ConfigProvider>);
