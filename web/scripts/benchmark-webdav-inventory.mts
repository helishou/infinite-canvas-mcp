import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { collectStorageKeys } from "../src/services/webdav-media-inventory.ts";

const pattern = /^(image|video|audio|file|video-reference|audio-reference):/;
function oldCollect(item: unknown, keys = new Set<string>()): string[] {
    if (typeof item === "string") {
        if (pattern.test(item)) keys.add(item);
        return [...keys];
    }
    if (!item || typeof item !== "object") return [...keys];
    if ("storageKey" in item && typeof item.storageKey === "string" && pattern.test(item.storageKey)) keys.add(item.storageKey);
    Object.values(item).forEach((child) => (Array.isArray(child) ? child.forEach(value => oldCollect(value, keys)) : oldCollect(child, keys)));
    return [...keys];
}

function fixture(size: number) {
    return { projects: [{ nodes: Array.from({ length: size }, (_, i) => ({
        id: `node-${i}`, title: `Clip ${i}`, metadata: {
            storageKey: `video:clip-${i}`, thumbnail: `image:preview-${i}`,
            segments: [{ reference: `image:shared-${i % 25}`, source: `video:clip-${i}` }],
        },
    })) }] };
}
function measure<T>(fn: () => T) {
    const before = performance.now();
    const result = fn();
    return { result, ms: performance.now() - before };
}

for (const size of [100, 1000, 5000]) {
    const data = fixture(size);
    const expected = oldCollect(data);
    for (const reversed of [false, true]) {
        const before = () => measure(() => oldCollect(data));
        const after = () => measure(() => collectStorageKeys(data));
        const [slow, fast] = reversed ? [after(), before()].reverse() : [before(), after()];
        assert.deepEqual(slow.result, expected);
        assert.deepEqual(fast.result, expected);
        console.log(JSON.stringify({ nodes: size, keys: expected.length, reversed, oldMs: slow.ms, newMs: fast.ms, speedup: slow.ms / fast.ms }));
    }
}
