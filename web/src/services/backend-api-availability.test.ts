import assert from "node:assert/strict";
import test from "node:test";
import { backendHealth, fetchBackendH3Defaults } from "./backend-api";

test("请求级不可用后，一次成功请求发出自愈事件", async (t) => {
    const events: string[] = [];
    const originalWindow = (globalThis as any).window;
    (globalThis as any).window = {
        location: { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3001", port: "3001", href: "http://127.0.0.1:3001/" },
        dispatchEvent: (event: Event) => { events.push(event.type); return true; },
    };
    t.after(() => {
        if (originalWindow === undefined) delete (globalThis as any).window;
        else (globalThis as any).window = originalWindow;
    });
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });

    globalThis.fetch = async () => Response.json({ ok: false, error: "reloading", code: "BACKEND_RELOADING" }, { status: 503 });
    await assert.rejects(fetchBackendH3Defaults(), /503/);
    assert.deepEqual(events, ["backend-unavailable"]);

    globalThis.fetch = async () => Response.json({ ok: true, defaults: {} });
    await fetchBackendH3Defaults();
    assert.deepEqual(events, ["backend-unavailable", "backend-request-ok"]);
});

test("health 探活能识别 dev 重载的 503，不当成掉线", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async () => Response.json({ ok: false, code: "BACKEND_RELOADING" }, { status: 503 });
    assert.deepEqual(await backendHealth(), { ok: false, reloading: true });

    globalThis.fetch = async () => Response.json({ ok: false, error: "offline" }, { status: 503 });
    assert.deepEqual(await backendHealth(), { ok: false, reloading: false });
});
