import assert from "node:assert/strict";
import test from "node:test";
import { continuityLedgerChanges, studioContinuityShot } from "./studio-continuity-ledger";

const ledger = (patch: Record<string, unknown> = {}) => ({
    contract_version: 2,
    facts: [{ id: "FACT1", value_descriptions: { outside: "stay outside" } }],
    timelines: [{ id: "MAIN", timeline_id: "MAIN" }],
    initial: [{ id: "INIT1", shot_id: "S1", timeline_id: "MAIN", fact_id: "FACT1", value: "outside" }],
    events: [{ id: "EV1", shot_id: "S1", timeline_id: "MAIN", fact_id: "FACT1", before: "outside", after: "inside" }],
    requirements: [{ id: "REQ1", shot_id: "S1", timeline_id: "MAIN", fact_id: "FACT1" }],
    coverage: [{ id: "COV1", scene_id: "SC1", source_block_id: "B1" }],
    ...patch,
});

test("未改动账本不产生任何结构化写入", () => {
    assert.deepEqual(continuityLedgerChanges(ledger(), structuredClone(ledger())), []);
});

test("改值生成 upsert，删行生成 delete，只动变化的集合", () => {
    const next = structuredClone(ledger());
    (next.facts as any[])[0].value_descriptions.outside = "walks back in";
    next.events = [] as any;
    (next.requirements as any[]).push({ id: "REQ2", shot_id: "S2", timeline_id: "MAIN", fact_id: "FACT1" });
    const changes = continuityLedgerChanges(ledger(), next);
    assert.deepEqual(changes.map(item => `${item.collection}:${item.action}:${item.id}`).sort(), [
        "events:delete:EV1",
        "facts:upsert:FACT1",
        "requirements:upsert:REQ2",
    ]);
    const fact = changes.find(item => item.collection === "facts");
    assert.equal((fact as any).value.value_descriptions.outside, "walks back in");
});

test("从空账本新增条目只生成 upsert；缺集合视为空", () => {
    const changes = continuityLedgerChanges(undefined, { contract_version: 2, facts: [{ id: "F1" }] });
    assert.deepEqual(changes, [{ collection: "facts", action: "upsert", id: "F1", value: { id: "F1" } }]);
});

test("镜头深链只定位当前剧集的唯一目标，保留镜头 ID 内的冒号", () => {
    const base = "dramaId=d&episodeId=e&workspace=continuity&target=shot:SH:03";
    const focus = (q: string, ep = "e", drama = "d") => studioContinuityShot(new URLSearchParams(q), ep, drama);
    assert.equal(focus(base), "SH:03");
    for (const q of [base + "&target=shot:SH01", base + "&episodeId=e", base.replace("continuity", "assets"),
        base.replace("shot:", "segment:"), base.replace("SH:03", "%20"), base.replace("&target=shot:SH:03", "")]) assert.equal(focus(q), undefined);
    assert.equal(focus(base, "other"), undefined);
    assert.equal(focus(base, "e", "other"), undefined);
});
