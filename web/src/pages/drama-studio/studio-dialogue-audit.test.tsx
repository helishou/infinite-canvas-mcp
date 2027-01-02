import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import zhCN from "../../i18n/locales/zh-CN";
import { StudioDialogueAudit } from "./studio-dialogue-audit";

test("dialogue review is offered only for a chosen archived clip and does not run on render", async () => {
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } }, initAsync: false });
    const render = (clip?: { targetId: string; storageKey: string; label: string }) => renderToStaticMarkup(
        <I18nextProvider i18n={i18n}><StudioDialogueAudit episodeId="ep" clip={clip} /></I18nextProvider>,
    );
    const missing = render();
    assert.match(missing, /disabled=""/);
    const selected = render({ targetId: "Clip-2", storageKey: "video:chosen", label: "第 2 段" });
    assert.doesNotMatch(selected, /disabled=""/);
    assert.match(selected, /自动对白核对/);
    assert.match(selected, /本地转录核对当前段的台词与时间/);
    assert.doesNotMatch(selected, /video:chosen/);
});

test("episode dialogue audit is offered for adopted clips without running on render", async () => {
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } }, initAsync: false });
    const render = (clips: Array<{ targetId: string; storageKey: string; label: string }>) => renderToStaticMarkup(
        <I18nextProvider i18n={i18n}><StudioDialogueAudit episodeId="ep" clips={clips} /></I18nextProvider>,
    );
    assert.match(render([]), /disabled=""/);
    const selected = render([{ targetId: "clip-1", storageKey: "video:one", label: "第 1 段" }]);
    assert.doesNotMatch(selected.split("</button>")[0], /disabled=""/);
    assert.match(selected.split("</button>")[1], /disabled=""/, "no final MP4 is intentionally disabled");
    assert.match(selected, /自动对白核对/);
    assert.doesNotMatch(selected, /video:one/, "render must never start transcription");
});

test("local repair locates only the exact current formal segment, never a final MP4 or already matched row", async () => {
    const { dialogueAuditRowState, dialogueAuditRepairTarget } = await import("./studio-dialogue-audit");
    const row = {targetId:"s2",storageKey:"video:take",plan:[]};
    const report=(status:"matched"|"review"|"inconclusive"|"no_dialogue")=>({status,lines:[],note:""});
    const targets=["s1","s2","s3"];
    assert.equal(dialogueAuditRowState({...row,reason:"no_dialogue"}),"unverified", "legacy skip is not evidence that audio was checked");
    assert.equal(dialogueAuditRowState({...row,report:report("no_dialogue")}),"no_dialogue");
    assert.equal(dialogueAuditRowState({...row,reason:"archive_missing"}),"unverified");
    assert.equal(dialogueAuditRowState({...row,report:report("matched")}),"matched");
    assert.equal(dialogueAuditRowState({...row,report:report("inconclusive")}),"review");
    assert.equal(dialogueAuditRepairTarget({...row,report:report("review")},targets,"segments"),"s2");
    assert.equal(dialogueAuditRepairTarget({...row,reason:"missing_selection",storageKey:""},targets,"segments"),"s2");
    assert.equal(dialogueAuditRepairTarget({...row,reason:"no_dialogue"},targets,"segments"),"s2");
    assert.equal(dialogueAuditRepairTarget({...row,report:report("no_dialogue")},targets,"segments"),undefined);
    assert.equal(dialogueAuditRepairTarget({...row,report:report("matched")},targets,"segments"),undefined);
    assert.equal(dialogueAuditRepairTarget({...row,report:report("review")},["s1"],"segments"),undefined);
    assert.equal(dialogueAuditRepairTarget({...row,report:report("review")},["s2","s2"],"segments"),undefined);
    assert.equal(dialogueAuditRepairTarget({...row,report:report("review")},targets,"final"),undefined);
});

test("dialogue review remains bound to the source hash, with revision fallback for old drafts", async () => {
    const { dialogueSourceMatches } = await import("./studio-dialogue-audit");
    assert.equal(dialogueSourceMatches("draft-A", 2, { sourceHash: "draft-A", revision: 1 }), true);
    assert.equal(dialogueSourceMatches("draft-A", 2, { sourceHash: "draft-B", revision: 2 }), false);
    assert.equal(dialogueSourceMatches("draft-A", 2, { revision: 2 }), false);
    assert.equal(dialogueSourceMatches(undefined, 2, { revision: 1 }), false);
    assert.equal(dialogueSourceMatches(undefined, 2, { revision: 2 }), true);
});
