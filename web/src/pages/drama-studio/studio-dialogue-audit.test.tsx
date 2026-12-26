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
    assert.doesNotMatch(selected, /disabled=""/);
    assert.match(selected, /自动对白核对/);
    assert.doesNotMatch(selected, /video:one/, "render must never start transcription");
});
