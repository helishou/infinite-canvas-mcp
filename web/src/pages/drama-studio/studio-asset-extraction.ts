import {
    fallbackAssetExtract,
    parseAssetExtract,
    type AssetExtractPromptInput,
} from "@basketikun/canvas-agent/drama/asset-extract";

export type StudioAssetExtractionResult = { created: number; skipped?: number; warning?: string };

export function selectAssetExtractionText(episode: {
    synopsis?: string;
    fullPlot?: string;
    sourceText?: string;
    sourceFormat?: string;
}): string {
    const importedScript = episode.sourceFormat === "script" || episode.sourceFormat === "storyboard";
    return (importedScript
        ? [episode.synopsis, episode.sourceText, episode.fullPlot]
        : [episode.synopsis, episode.fullPlot, episode.sourceText]
    ).map(text => text?.trim()).find(Boolean) ?? "";
}

export function selectAssetExtractionEpisode(
    episodes: ReadonlyArray<{ id: string }>, pickedId: string, currentId: string,
): string {
    if (episodes.some(episode => episode.id === pickedId)) return pickedId;
    if (episodes.some(episode => episode.id === currentId)) return currentId;
    return episodes.length === 1 ? episodes[0].id : "";
}

export async function readStudioAssetExtraction(
    readModelResult: () => Promise<string>, input: AssetExtractPromptInput,
) {
    try {
        const text = (await readModelResult()).trim();
        if (!text) throw new Error("提取模型返回了空内容");
        return { assets: parseAssetExtract(text, { allowEmpty: true }), warning: undefined };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const assets = fallbackAssetExtract(input);
        if (!assets.length) throw new Error(reason || "模型提取未完成");
        return { assets, warning: reason || "模型提取未完成" };
    }
}
