import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = await mkdtemp(path.join(os.tmpdir(), "h3-stop-vite-"));
const server = await createServer({ root: path.resolve(import.meta.dirname, ".."), cacheDir,
    server: { port: 0, host: "127.0.0.1", hmr: false }, optimizeDeps: { entries: ["tests/h3-motion-group.html"] } });
let browser;
try {
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH, args: process.env.CHROMIUM_TEST_ARGS?.split(" ").filter(Boolean) });
    const page = await browser.newPage({ viewport: { width: 1700, height: 1200 } });
    const writes = [], reads = [], errors = [];
    page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
    let pendingA, mode = "hold";
    await page.route("**/tasks/**", async route => {
        const req = route.request(), [, , id, action] = new URL(req.url()).pathname.split("/");
        if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "*", "access-control-allow-headers": "*" } });
        if (action === "status") { reads.push(id); return route.fulfill({ json: { ok: true, task: { id, status: "running" } } }); }
        assert.equal(action, "cancel"); assert.equal(req.method(), "POST");
        const { binding } = req.postDataJSON();
        writes.push({ id, binding });
        if (id === "p-a" && mode === "hold") { pendingA = route; return; }
        if (mode === "legacy") return route.fulfill({ json: { ok: true, task: { id, status: "running", stopAfterCurrent: true } } });
        return route.fulfill({ json: { ok: true, releasedBinding: { ...binding, taskId: id } } });
    });
    const stop = page.locator(".nfh3-panel-actions .minimax-reset").first();
    const reset = page.getByRole("button", { name: "重置并重新生成", exact: true });
    const card = id => page.locator('[data-segment-id="' + id + '"]');
    const observed = action => page.waitForRequest(req => req.method() === "POST" && req.url().includes(action));
    await page.goto(origin + "/tests/h3-motion-group.html?stop-fixture", { waitUntil: "commit" });
    await stop.waitFor({ timeout: 60000 });
    await Promise.all([observed("p-a/cancel"), stop.click()]);
    await card("b").click();
    assert.equal(await stop.isEnabled(), true);
    await Promise.all([observed("p-b/cancel"), stop.click()]);
    await card("a").click();
    assert.equal(await stop.isDisabled(), true);
    await pendingA.fulfill({ json: { ok: true, task: { id: "p-a", status: "cancelled" } } });
    const waitEnabled = () => page.waitForFunction(() => !document.querySelector(".nfh3-panel-actions .minimax-reset").disabled);
    await waitEnabled();

    mode = "legacy";
    await reset.click();
    await page.getByText("Backend 尚未停止当前 H3 任务", { exact: false }).first().waitFor();
    const evidence = async () => JSON.parse(await page.getByTestId("evidence").textContent()).calls;
    assert.deepEqual(await evidence(), []);
    assert.deepEqual(reads, ["p-a"]);
    mode = "released";
    await reset.click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("[data-testid=evidence]").textContent).calls.length === 1);
    assert.equal((await evidence())[0].segmentId, "a");
    mode = "hold";
    await Promise.all([observed("p-a/cancel"), reset.click()]);
    await page.getByRole("button", { name: "Replace A owner" }).click();
    const done = page.waitForResponse(res => res.url().includes("p-a/cancel"));
    await pendingA.fulfill({ json: { ok: true, task: { id: "p-a", status: "cancelled" } } });
    await (await done).finished();
    // A round trip through another real control proves the stale response did not enqueue a different Clip.
    await card("b").click(); mode = "released";
    await reset.click();
    await page.waitForFunction(() => JSON.parse(document.querySelector("[data-testid=evidence]").textContent).calls.at(-1)?.segmentId === "b");
    assert.deepEqual((await evidence()).map(x => x.segmentId), ["a", "b"]);
    assert.deepEqual(writes.map(x => x.id), ["p-a", "p-b", "p-a", "p-a", "p-a", "p-b"]);
    for (const { id, binding } of writes) assert.deepEqual(binding, { projectId: "motion-fixture", nodeId: "h3", segmentId: id.slice(2), childTaskId: "c-" + id.slice(2) });
    assert.deepEqual(errors, []);
    console.log("H3 stop/reset controls: cross-Clip isolation, exact stale-binding release, no duplicate on live legacy receipt or newer owner.");
} finally {
    await browser?.close(); await server.close(); await rm(cacheDir, { recursive: true, force: true });
}
