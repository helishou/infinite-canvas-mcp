import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider, theme } from "antd";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { ContinuityPanel } from "../src/pages/drama/continuity-panel";
import i18n from "../src/i18n";
import "../src/styles/globals.css";

const params = new URLSearchParams(location.search);
const firstChange = params.get("scenario") === "first-change";
const emptyLedger = params.get("scenario") === "empty-ledger";
const dark = params.has("dark");
const appearances = params.get("scenario") === "appearances";
if (dark) document.documentElement.classList.add("dark");
if (params.has("english")) void i18n.changeLanguage("en-US");
const subject = { id: "SUB_CUI", entityRef: { kind: "character", id: "C_CUI" }, display_name: "翠子" };
const fact = {
    id: "F_GRIP", object_kind: "character", object_id: "C_CUI", display_name: "抓握状态",
    allowed_values: ["not_holding", "holding", "released"],
    value_descriptions: { not_holding: "尚未抓住顺子的手臂", holding: "左手握住顺子的右上臂", released: "已松开顺子的手臂" },
};
const shots = [
    { id: "SH01", title: "翠子伸手抓住顺子", scene_id: "SC02", source_scene_id: "SC02", story_order: 0, timeline_id: "T", duration_frames: 96, subject_usages: [{ subjectId: "SUB_CUI", presentation: "visible", localStartFrame: 0, localEndFrame: 96 }] },
    { id: "SH02", title: "顺子回头看向翠子", scene_id: "SC02", source_scene_id: "SC02", story_order: 1, timeline_id: "T", duration_frames: 96, subject_usages: [{ subjectId: "SUB_CUI", presentation: "visible", localStartFrame: 0, localEndFrame: 96 }] },
];
if (firstChange || emptyLedger) {
    shots[0].subject_usages[0].localStartFrame = 12;
    shots[0].subject_usages[0].localEndFrame = 60;
    shots.push({ ...shots[1], id: "SH03", story_order: 2, title: "翠子再次出镜" });
    shots[1].subject_usages = [];
    shots[1].title = "院子空镜";
}
if (emptyLedger) shots.push({ ...shots[2], id: "SH04", story_order: 3, title: "翠子与原衣装再次出镜" });
if (appearances) {
    const template = shots[1];
    for (let i = 1; i < 12; i++) {
        shots[i] = { ...template, id: `SH${String(i + 1).padStart(2, "0")}`, story_order: i,
            title: i === 11 ? "翠子在远处再次出镜" : `院子空镜 ${i}`, subject_usages: i === 11 ? template.subject_usages : [] };
    }
}
const segments = [{ id: "C1", shot_ids: shots.map(shot => shot.id) }];
const scenes = [{ id: "SC02", scene_id: "SC02", scene_name: "第二场 · 院子", blocks: [{ id: "B01", kind: "action", text: "翠子抓住顺子的手臂。" }] }];
const original = {
    contract_version: 2, facts: [fact], timelines: [{ id: "T", display_name: "主时间线" }],
    initial: [{ timeline_id: "T", fact_id: "F_GRIP", value: "not_holding" }],
    events: [{ id: "EV_GRIP", timeline_id: "T", fact_id: "F_GRIP", shot_id: "SH01", local_frame: 24, before: "not_holding", after: "holding", reason: "翠子伸出左手抓住顺子的右上臂。", source_anchor: { block_id: "B01" } }],
    requirements: [{ id: "R1", timeline_id: "T", shot_id: "SH01", fact_id: "F_GRIP", kind: "change", event_ids: ["EV_GRIP"], source_anchor: { block_id: "B01" } }],
    coverage: [{ id: "COV1", timeline_id: "T", evidence_kind: "explicit_change", fact_ids: ["F_GRIP"], event_ids: ["EV_GRIP"], shot_ids: ["SH01"], source_anchor: { block_id: "B01" }, source_digest: "fixture" }],
};
if (appearances) original.events.push({ ...original.events[0], id: "EV_RELEASE", shot_id: "SH12", local_frame: 1,
    before: "holding", after: "released", reason: "翠子放开了手。" });
const ledger = firstChange || emptyLedger ? { ...original, facts: emptyLedger ? [] : original.facts, initial: [], events: [], requirements: [], coverage: [] }
    : params.has("legacy") ? { ...original, contract_version: 1 } : original;
const source = { prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, subject_registry: [subject], shots, segments, script_scenes: scenes, ledger };

function Panel() {
    const [saved, setSaved] = useState<Record<string, any>>(ledger);
    const [draft, setDraft] = useState<string>();
    const [saves, setSaves] = useState(0);
    return <main className="p-4" style={{ height: "100vh" }}>
        <ContinuityPanel ledger={saved} source={source} sourceHash={JSON.stringify(saved)} scenes={scenes}
            locations={[{ id: "ENV_YARD", name: "院子" }]} characters={[{ id: "C_CUI", name: "翠子" }]} assets={[]}
            shots={shots} segments={segments} boundaries={[]} subjectAssembly titleAlreadyVisible
            draftValue={draft} onDraftChange={setDraft} busy={false} editable={!params.has("readonly")}
            onSave={async next => { setSaves(count => count + 1); setSaved(structuredClone(next)); return true; }}
            onCheck={async () => {}} onLocate={() => {}} onBoundary={() => {}} onSnapshot={() => {}} />
        <output hidden data-testid="continuity-ledger" data-saves={saves}>{JSON.stringify(saved)}</output>
    </main>;
}
const router = createMemoryRouter([{ path: "/", element: <Panel /> }]);
createRoot(document.getElementById("root")!).render(<ConfigProvider theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm }}><App><RouterProvider router={router} /></App></ConfigProvider>);
