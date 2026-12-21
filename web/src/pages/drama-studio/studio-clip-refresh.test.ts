import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { refreshStudioClipInputs, studioDramaKey, studioEpisodeCanvasQuery, studioProductionQuery } from "./studio-queries";

test("an acknowledged H3 edit retires older reads and refreshes only its Studio Clip inputs", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const scope = ["http://backend", "drama"] as const;
    const production = studioProductionQuery(scope, "ep").queryKey;
    const canvas = studioEpisodeCanvasQuery(scope, "ep", "canvas").queryKey;
    const oldCanvas = studioEpisodeCanvasQuery(scope, "ep", "old-canvas").queryKey;
    const otherEpisode = studioProductionQuery(scope, "other").queryKey;
    const unrelated = [oldCanvas, otherEpisode, studioDramaKey(scope, "logs")];
    for (const key of [production, canvas, ...unrelated]) client.setQueryData(key, "before");
    const requests: { signal: AbortSignal; resolve: (value: string) => void }[] = [];
    const canvasObserver = new QueryObserver(client, {
        queryKey: canvas, queryFn: ({ signal }) => new Promise<string>(resolve => requests.push({ signal, resolve })),
    });
    const productionObserver = new QueryObserver(client, { queryKey: production, queryFn: async () => "new source" });
    const cleanup = [canvasObserver.subscribe(() => {}), productionObserver.subscribe(() => {})];
    try {
        const staleRequest = canvasObserver.refetch();
        await new Promise<void>(resolve => setImmediate(resolve));
        const refresh = refreshStudioClipInputs(client, scope, "ep", "canvas");
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(requests.length, 2);
        assert.equal(requests[0].signal.aborted, true);
        requests[0].resolve("stale response");
        requests[1].resolve("new references");
        await Promise.all([staleRequest, refresh]);
        assert.equal(client.getQueryData(canvas), "new references");
        assert.equal(client.getQueryData(production), "new source");
        for (const key of unrelated) {
            assert.equal(client.getQueryData(key), "before");
            assert.equal(client.getQueryState(key)?.isInvalidated, false);
        }
    } finally {
        cleanup.forEach(unsubscribe => unsubscribe());
        client.clear();
    }
});

test("strict Studio conflict recovery reports a failed canvas reread instead of claiming references are fresh", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const scope = ["http://backend", "drama"] as const;
    const production = studioProductionQuery(scope, "ep").queryKey;
    const canvas = studioEpisodeCanvasQuery(scope, "ep", "canvas").queryKey;
    const failed = new Error("canvas read failed");
    client.setQueryData(production, "old source");
    client.setQueryData(canvas, "old inputs");
    const cleanup = [
        new QueryObserver(client, { queryKey: production, queryFn: async () => "new source" }).subscribe(() => {}),
        new QueryObserver(client, { queryKey: canvas, queryFn: async () => { throw failed; } }).subscribe(() => {}),
    ];
    try {
        await assert.rejects(refreshStudioClipInputs(client, scope, "ep", "canvas", true), /canvas read failed/);
        assert.equal(client.getQueryData(canvas), "old inputs");
    } finally {
        cleanup.forEach(unsubscribe => unsubscribe());
        client.clear();
    }
});
