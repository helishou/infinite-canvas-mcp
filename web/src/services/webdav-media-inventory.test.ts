import assert from "node:assert/strict";
import test from "node:test";
import { collectStorageKeys } from "./webdav-media-inventory";

const pattern = /^(image|video|audio|file|video-reference|audio-reference):/;
function original(value: unknown, keys = new Set<string>()): string[] {
    if (typeof value === "string") {
        if (pattern.test(value)) keys.add(value);
        return [...keys];
    }
    if (!value || typeof value !== "object") return [...keys];
    if ("storageKey" in value && typeof value.storageKey === "string" && pattern.test(value.storageKey)) keys.add(value.storageKey);
    Object.values(value).forEach((item) => Array.isArray(item) ? item.forEach((child) => original(child, keys)) : original(item, keys));
    return [...keys];
}

test("media inventory agrees with previous manifest ordering and deduplication on generated persisted records", () => {
    let state = 0xb77a1425;
    const next = (max: number) => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return state % max;
    };
    const keys = ["image:a", "video:a", "audio:b", "file:b", "video-reference:c", "audio-reference:c", "https://example.test/v.mp4", "", 25, null];
    function fixture(depth: number): unknown {
        switch (depth > 0 ? next(4) : 0) {
            case 1: return [fixture(depth - 1), fixture(depth - 1), fixture(depth - 1)];
            case 2: return { primary: fixture(depth - 1), storageKey: keys[next(keys.length)], nested: fixture(depth - 1) };
            case 3: return { item: fixture(depth - 1), nested: [fixture(depth - 1), { storageKey: keys[next(keys.length)] }] };
            default: return keys[next(keys.length)];
        }
    }
    for (let i = 0; i < 2000; i++) {
        const value = fixture(5);
        const expected = original(value);
        assert.deepEqual(collectStorageKeys(value), expected, `case ${i}`);
        assert.deepEqual(collectStorageKeys([value, value]), expected);
    }
});

test("inventory handles deep snapshots without relying on the JS recursion limit", () => {
    let nested: unknown = "image:bottom";
    for (let i = 0; i < 30_000; i++) nested = { child: nested };
    assert.deepEqual(collectStorageKeys(nested), ["image:bottom"]);
});
