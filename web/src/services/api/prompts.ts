import { runPromptSource, type RawPrompt } from "./prompt-source-runtime";
import { usePromptSourceStore } from "@/stores/use-prompt-source-store";
import { CUSTOM_PROMPTS_CATEGORY, CUSTOM_PROMPTS_SOURCE_ID, useCustomPromptsStore } from "@/stores/use-custom-prompts-store";
import { fetchBackendPromptCache, fetchBackendPromptCacheSummary, saveBackendPromptCache } from "@/services/backend-api";
import i18n from "@/i18n";
import type { PromptSource } from "./prompt-source-presets";

export type Prompt = RawPrompt & {
    sourceId: string;
    category: string;
    githubUrl: string;
};

export const isCustomPrompt = (prompt: Prompt) => prompt.sourceId === CUSTOM_PROMPTS_SOURCE_ID;

export const ALL_PROMPTS_OPTION = "all";

export type PromptListResponse = {
    items: Prompt[];
    tags: string[];
    categories: string[];
    total: number;
};

export type PromptSourceStatus = {
    sourceId: string;
    count: number;
    lastSuccessAt: string;
    lastError: string;
};

export type PromptSourceRefreshResult = PromptSourceStatus & {
    sourceName: string;
    success: boolean;
};

export type PromptSourceRefreshSummary = {
    results: PromptSourceRefreshResult[];
    total: number;
    successCount: number;
    failureCount: number;
};

type SourceCache = PromptSourceStatus & {
    items: Prompt[];
    fetchedAt: number;
    signature: string;
    lastAttemptAt?: number;
    lastAttemptSignature?: string;
};
type SourceCacheMeta = Omit<SourceCache, "items">;

const cacheTtlMs = 1000 * 60 * 60;
const promptCache = new Map<string, SourceCache>();
const loadingSources = new Map<string, Promise<PromptSourceRefreshResult>>();
const customPromptSource: PromptSource = { id: CUSTOM_PROMPTS_SOURCE_ID, name: CUSTOM_PROMPTS_CATEGORY, url: "", homepage: "", enabled: true, builtIn: false };

function enabledSources() {
    return usePromptSourceStore.getState().sources.filter((source) => source.enabled);
}

function cacheKey(sourceId: string) {
    return `prompt-source:${sourceId}`;
}

function sourceSignature(source: PromptSource) {
    const value = `${source.name}\n${source.url}\n${source.homepage}`;
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) | 0;
    return `${value.length}:${hash}`;
}

function withSourceMeta(source: PromptSource, items: RawPrompt[]): Prompt[] {
    return items.map((item) => ({
        ...item,
        description: item.description || "",
        referenceImageUrls: Array.isArray(item.referenceImageUrls) ? item.referenceImageUrls : [],
        sourceId: source.id,
        category: source.name,
        githubUrl: item.sourceUrl || source.homepage,
    }));
}

export function withCustomPromptMeta(items: RawPrompt[]): Prompt[] {
    return withSourceMeta(customPromptSource, items);
}

async function readSourceCache(sourceId: string) {
    const key = cacheKey(sourceId);
    const memory = promptCache.get(key);
    if (memory) return memory;
    try {
        const cached = (await fetchBackendPromptCache<SourceCache>(sourceId)).cache;
        if (cached && Array.isArray(cached.items)) {
            promptCache.set(key, cached);
            return cached;
        }
    } catch { /* Backend 不可用时继续走在线拉取 */ }
    return null;
}

async function writeSourceCache(sourceId: string, cache: SourceCache) {
    promptCache.set(cacheKey(sourceId), cache);
    try { await saveBackendPromptCache(sourceId, cache); } catch { /* 内存缓存仍可继续使用 */ }
}

async function refreshSourceRecord(source: PromptSource): Promise<PromptSourceRefreshResult> {
    const previous = await readSourceCache(source.id);
    try {
        const items = withSourceMeta(source, await runPromptSource(source));
        const lastSuccessAt = new Date().toISOString();
        const cache: SourceCache = { sourceId: source.id, items, count: items.length, fetchedAt: Date.now(), lastSuccessAt, lastError: "", signature: sourceSignature(source), lastAttemptAt: Date.now(), lastAttemptSignature: sourceSignature(source) };
        await writeSourceCache(source.id, cache);
        return { sourceId: source.id, sourceName: source.name, count: items.length, lastSuccessAt, lastError: "", success: true };
    } catch (error) {
        const lastError = error instanceof Error ? error.message : String(error);
        const cache: SourceCache = {
            sourceId: source.id,
            items: previous?.items || [],
            count: previous?.items?.length || 0,
            fetchedAt: previous?.fetchedAt || 0,
            lastSuccessAt: previous?.lastSuccessAt || "",
            lastError,
            signature: previous?.signature || sourceSignature(source),
            lastAttemptAt: Date.now(),
            lastAttemptSignature: sourceSignature(source),
        };
        await writeSourceCache(source.id, cache);
        return { sourceId: source.id, sourceName: source.name, count: cache.count, lastSuccessAt: cache.lastSuccessAt, lastError, success: false };
    }
}

function getOrStartRefresh(source: PromptSource) {
    const current = loadingSources.get(source.id);
    if (current) return current;
    const loading = refreshSourceRecord({ ...source }).finally(() => loadingSources.delete(source.id));
    loadingSources.set(source.id, loading);
    return loading;
}

// A failed fetch does not make cached content fresh, but it must still respect
// the configured refresh interval at every automatic entry point.
function shouldRefreshSource(source: PromptSource, cached: SourceCacheMeta | null, maxAgeMs: number, now = Date.now()) {
    if (!cached) return true;
    const signature = sourceSignature(source);
    const attemptedSignature = cached.lastAttemptSignature ?? cached.signature;
    if (attemptedSignature !== signature) return true;
    if (cached.lastError && typeof cached.lastAttemptAt === "number") {
        return now - cached.lastAttemptAt >= maxAgeMs;
    }
    return cached.signature !== signature || now - cached.fetchedAt >= maxAgeMs;
}

function failureRefreshInterval() {
    const minutes = usePromptSourceStore.getState().schedule.intervalMinutes;
    return minutes > 0 ? minutes * 60_000 : cacheTtlMs;
}

async function getSourcePrompts(source: PromptSource): Promise<Prompt[]> {
    const cached = await readSourceCache(source.id);
    if (cached) {
        const stale = shouldRefreshSource(source, cached, cached.lastError ? failureRefreshInterval() : cacheTtlMs);
        if (stale) {
            const refresh = getOrStartRefresh(source);
            if (!cached.items.length && cached.lastError) {
                const result = await refresh;
                return result.success ? (await readSourceCache(source.id))?.items || [] : withSourceMeta(source, cached.items);
            }
            void refresh.catch(() => undefined);
        }
        return withSourceMeta(source, cached.items);
    }
    const result = await getOrStartRefresh(source);
    if (!result.success) throw new Error(result.lastError);
    return (await readSourceCache(source.id))?.items || [];
}

async function getAllPrompts(): Promise<Prompt[]> {
    const [custom, settled] = await Promise.all([
        getCustomPrompts(),
        Promise.all(enabledSources().map(async (source) => {
            try {
                return await getSourcePrompts(source);
            } catch {
                return [];
            }
        })),
    ]);
    return [...custom, ...settled.flat()];
}

async function getCustomPrompts(): Promise<Prompt[]> {
    const store = useCustomPromptsStore.getState();
    if (!store.loaded) await store.load();
    return withCustomPromptMeta(useCustomPromptsStore.getState().prompts);
}

export async function fetchPrompts({ keyword = "", tag = [], category = ALL_PROMPTS_OPTION, page = 1, pageSize = 20 }: { keyword?: string; tag?: string[]; category?: string; page?: number; pageSize?: number } = {}) {
    const items = await getAllPrompts();
    const normalizedKeyword = keyword.trim().toLowerCase();
    const normalizedPage = Math.max(1, page);
    const normalizedPageSize = Math.max(1, Math.min(100, pageSize));
    const withoutTagFilter = filterPrompts(items, { keyword: normalizedKeyword, category, tags: [] });
    const filtered = filterPrompts(items, { keyword: normalizedKeyword, category, tags: tag });
    const categories = [CUSTOM_PROMPTS_CATEGORY, ...enabledSources().map((source) => source.name)];

    return {
        items: filtered.slice((normalizedPage - 1) * normalizedPageSize, normalizedPage * normalizedPageSize),
        tags: collectTags(withoutTagFilter),
        categories,
        total: filtered.length,
    };
}

export async function fetchSourcePrompts(sourceId: string): Promise<Prompt[]> {
    const source = usePromptSourceStore.getState().sources.find((item) => item.id === sourceId);
    if (!source) throw new Error(i18n.t("prompts.sourceMissing"));
    return getSourcePrompts(source);
}

export async function refreshSource(sourceId: string): Promise<PromptSourceRefreshResult> {
    const source = usePromptSourceStore.getState().sources.find((item) => item.id === sourceId);
    if (!source) throw new Error(i18n.t("prompts.sourceMissing"));
    const result = await getOrStartRefresh(source);
    if (!result.success) throw new Error(result.lastError);
    return result;
}

export async function refreshAllSources(): Promise<PromptSourceRefreshSummary> {
    const results = await Promise.all(enabledSources().map(getOrStartRefresh));
    return summarizeRefresh(results);
}

/** 到期判定只需要元字段；一次批量读取替代 N 次整份缓存 GET。失败时退回逐源读取。 */
async function readSourceMetaMap(sources: PromptSource[]): Promise<Map<string, SourceCacheMeta>> {
    if (!sources.length) return new Map();
    try {
        const { entries } = await fetchBackendPromptCacheSummary(sources.map((source) => source.id));
        return new Map(Object.entries(entries).map(([id, value]) => [id, value as SourceCacheMeta]));
    } catch {
        const pairs = await Promise.all(sources.map(async (source) => [source.id, await readSourceCache(source.id)] as const));
        return new Map(pairs.filter((entry): entry is readonly [string, SourceCache] => Boolean(entry[1])));
    }
}

export async function refreshDueSources(maxAgeMs: number): Promise<PromptSourceRefreshSummary> {
    const all = enabledSources();
    const meta = await readSourceMetaMap(all);
    const sources = all.filter((source) => shouldRefreshSource(source, meta.get(source.id) || null, maxAgeMs));
    const results = await Promise.all(sources.map(getOrStartRefresh));
    return summarizeRefresh(results);
}

export async function fetchPromptSourceStatuses(): Promise<Record<string, PromptSourceStatus>> {
    const sources = usePromptSourceStore.getState().sources;
    const meta = await readSourceMetaMap(sources);
    return Object.fromEntries(sources.map((source) => {
        const cache = meta.get(source.id);
        return [source.id, { sourceId: source.id, count: Number(cache?.count) || 0, lastSuccessAt: cache?.lastSuccessAt || "", lastError: cache?.lastError || "" }];
    }));
}

function summarizeRefresh(results: PromptSourceRefreshResult[]): PromptSourceRefreshSummary {
    return {
        results,
        total: results.reduce((total, item) => total + item.count, 0),
        successCount: results.filter((item) => item.success).length,
        failureCount: results.filter((item) => !item.success).length,
    };
}

function filterPrompts(items: Prompt[], options: { keyword: string; category: string; tags: string[] }) {
    return items.filter((item) => {
        if (isActiveOption(options.category) && item.category !== options.category) return false;
        if (options.tags.length && !options.tags.some((tag) => item.tags.includes(tag))) return false;
        if (!options.keyword) return true;
        return [item.title, item.prompt, item.description, item.category, ...item.tags].join(" ").toLowerCase().includes(options.keyword);
    });
}

function collectTags(items: Prompt[]) {
    return Array.from(new Set(items.flatMap((item) => item.tags).filter(Boolean)));
}

function isActiveOption(value: string) {
    return value && value !== ALL_PROMPTS_OPTION && value !== "all";
}

export function formatPromptDate(value: string, locale?: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
