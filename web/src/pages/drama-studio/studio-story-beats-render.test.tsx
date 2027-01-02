import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type { EpisodeProduction } from "@/services/backend-api";
import type { StudioEpisode } from "./use-studio-data";
import { StudioDetailPanel } from "./studio-detail-panel";

function renderStory(draft: Record<string, unknown>) {
    const production = { episodeId: "ep", revision: 1, draft } as unknown as EpisodeProduction;
    const ignore = () => {};
    const client = new QueryClient();
    try {
        return renderToStaticMarkup(<QueryClientProvider client={client}>
            <StudioDetailPanel tab="story" episode={{ id: "ep", no: 1, synopsis: "本集梗概正文" } as StudioEpisode}
                production={production} clipMedia={[]} onCompose={ignore} onExportJianying={ignore}
                onRescript={ignore} onOpenCanvas={ignore} onSwitchToScript={ignore} />
        </QueryClientProvider>);
    } finally { client.clear(); }
}

test("无导演源稿的分集，剧本页直接展示本集已保存的钩子和悬念", () => {
    const html = renderStory({ storyBeats: { hook: "雨夜有人敲门", cliffhanger: "屋里传来自己的声音" } });
    assert.match(html, /data-studio-script-beats/);
    assert.match(html, /雨夜有人敲门/);
    assert.match(html, /屋里传来自己的声音/);
    assert.match(html, /本集梗概正文/);
});

test("剧本页仍可回读旧节拍；显式清空后不可回填旧值", () => {
    const director = { source: { opening_hook: "旧开场", ending_hook: "旧悬念" } };
    const legacy = renderStory({ director });
    assert.match(legacy, /旧开场/);
    assert.match(legacy, /旧悬念/);
    const cleared = renderStory({ director, storyBeats: { hook: "", cliffhanger: "新的悬念" } });
    assert.doesNotMatch(cleared, /旧开场|旧悬念/);
    assert.match(cleared, /新的悬念/);
});
