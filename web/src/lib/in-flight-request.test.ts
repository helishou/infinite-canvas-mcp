import assert from "node:assert/strict";
import test from "node:test";
import { coalesceInFlightRequest } from "./in-flight-request";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

test("identical concurrent reads share one promise, then a later read starts fresh", async () => {
    const pending = deferred<string>();
    let calls = 0;
    const first = coalesceInFlightRequest("GET /same", () => { calls++; return pending.promise; });
    const duplicate = coalesceInFlightRequest("GET /same", () => { calls++; return Promise.resolve("wrong"); });

    assert.strictEqual(duplicate, first);
    assert.equal(calls, 1);
    pending.resolve("same response");
    assert.equal(await first, "same response");

    const later = coalesceInFlightRequest("GET /same", () => { calls++; return Promise.resolve("fresh response"); });
    assert.equal(await later, "fresh response");
    assert.equal(calls, 2);
});

for (const oldFirst of [true, false]) {
    test(`a refresh replaces a stale read, sharing only the current promise (old resolves ${oldFirst ? "first" : "last"})`, async () => {
        const stale = deferred<string>(), current = deferred<string>();
        const key = "GET /readiness:" + oldFirst;
        const oldRead = coalesceInFlightRequest(key, () => stale.promise);
        const freshRead = coalesceInFlightRequest(key, () => current.promise, "work");
        const another = (workId?: string) => coalesceInFlightRequest(key, async () => "later", workId);
        assert.notStrictEqual(oldRead, freshRead);
        assert.strictEqual(another("work"), freshRead);
        assert.strictEqual(another(), freshRead);
        if (oldFirst) {
            stale.resolve("old");
            assert.equal(await oldRead, "old");
            assert.strictEqual(another(), freshRead);
        }
        current.resolve("new");
        assert.equal(await freshRead, "new");
        assert.equal(await another(), "later");
        if (!oldFirst) {
            stale.resolve("old");
            assert.equal(await oldRead, "old");
        }
        assert.equal(await another(), "later");
    });
}

test("a second backend update during a refresh wins even if the previous update finishes last", async () => {
    const key = "GET /follow";
    const first = deferred<number>(), last = deferred<number>();
    const old = coalesceInFlightRequest(key, () => first.promise, Symbol());
    const latest = coalesceInFlightRequest(key, () => last.promise, Symbol());
    assert.notStrictEqual(old, latest);
    assert.strictEqual(coalesceInFlightRequest(key, async () => 0), latest);
    last.resolve(2);
    assert.equal(await latest, 2);
    first.resolve(1);
    assert.equal(await old, 1);
    assert.equal(await coalesceInFlightRequest(key, async () => 3), 3);
});

test("failed reads are removed so a later request can retry", async () => {
    let calls = 0;
    const request = () => coalesceInFlightRequest("GET /retry", () => {
        calls++;
        return Promise.reject(new Error("temporary failure"));
    });

    await assert.rejects(request(), /temporary failure/);
    await assert.rejects(request(), /temporary failure/);
    assert.equal(calls, 2);
});
