import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { once } from "node:events";
import { fork } from "node:child_process";
import { chromium } from "playwright";
import { createServer } from "vite";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-delete-"));
const child = fork(path.join(import.meta.dirname, "studio-asset-delete-fixture.ts"), [dir], {
    cwd: path.resolve(import.meta.dirname, "../../backend"),
    execArgv: ["--import", new URL("../../backend/node_modules/tsx/dist/loader.mjs", import.meta.url).href],
    env: { ...process.env, INFINITE_CANVAS_DATA_DIR: dir, INFINITE_CANVAS_BACKEND_TOKEN: "studio-delete-fixture" },
});
const server = await createServer({ root: path.resolve(import.meta.dirname, ".."), server: { host: "127.0.0.1", port: 0, hmr: false }, optimizeDeps: { include: ["dayjs", "zustand/react/shallow"], entries: ["tests/studio-refresh.html"] } });
let browser;
try {
    const [{ url: backend, shared }] = await once(child, "message");
    await server.listen();
    const origin = "http://127.0.0.1:" + server.httpServer.address().port;
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [], deletes = [];
    let impactRequests = 0;
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => sessionStorage.setItem("backend-connection", JSON.stringify({ url: "http://127.0.0.1:17370", token: "studio-delete-fixture" })));
    await page.routeWebSocket("**/*", ws => ws.url().startsWith(origin.replace("http:", "ws:") + "/?") ? ws.connectToServer() : ws.close());
    await page.route("**/*", async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin === origin && req.method() === "GET" && !/^\/(api|agent|media|events|camera-library)\b/.test(url.pathname)) return route.continue();
        if (url.pathname.startsWith("/canvas/draft-sessions/")) return route.fulfill({ json: { ok: true, lease: { active: true, owned: true, expiresAt: Date.now() + 60_000 } } });
        if (url.pathname.endsWith("/impact") && url.pathname.includes("/cast/")) {
            impactRequests++;
            return route.fulfill({status: 503, json: {ok: false, error: "fixture impact unavailable"}});
        }
        if (url.pathname.startsWith("/canvas/projects/") && url.pathname.endsWith("/ops") && req.method() === "POST") deletes.push({ path: url.pathname, body: req.postDataJSON() });
        const res = await fetch(backend + url.pathname + url.search, { method: req.method(), headers: { Authorization: "Bearer studio-delete-fixture", "content-type": "application/json" }, ...(req.postData() ? { body: req.postData() } : {}) });
        if (res.status === 404 && req.method() === "GET") return route.fulfill({ json: { ok: true, assets: [], tasks: [], projects: [], versions: [], logs: [] } });
        return route.fulfill({ status: res.status, contentType: res.headers.get("content-type") || "application/json", body: Buffer.from(await res.arrayBuffer()) });
    });
    const get = async p => (await fetch(backend + p, { headers: { Authorization: "Bearer studio-delete-fixture" } })).json();
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep1&theme=" + (process.argv.includes("--dark") ? "dark" : "light"));
    await page.getByRole("button", { name: "项目资产", exact: true }).click({timeout:60000});
    // Whole-drama coverage is a read-only view of persisted structured facts.
    await page.getByRole("button", {name:"按集核查",exact:true}).click();
    const coverage = page.locator("[data-studio-asset-coverage]");
    await coverage.getByText(/已核查 0\/1 集/).waitFor();
    assert.match(await coverage.innerText(), /共享源 3/);
    await coverage.getByRole("button",{name:"查看全剧"}).click();
    await coverage.getByText("尚未完成分镜",{exact:true}).waitFor();
    await coverage.getByRole("button",{name:"第 1 集",exact:true}).click();
    await coverage.getByRole("button",{name:"重新检查"}).click();
    await coverage.getByText(/已核查 0\/1 集/).waitFor();
    await coverage.getByRole("button",{name:"收起"}).click();
    assert.equal(deletes.length,0);
    await page.getByRole("button",{name:"资产库",exact:true}).click();
    const cast = page.locator("[data-studio-cast]");
    const card = name => cast.locator("[data-studio-cast-card]").filter({ hasText: name });
    const selectTab = name => cast.getByRole("tab", { name: new RegExp("^" + name + "\\s*\\d*\\s*$") }).click();
    const remove = async (name, cancel = false) => {
        await card(name).first().click();
        await cast.locator("[data-studio-cast-delete]").click();
        const dialog = page.locator(".ant-modal-confirm").filter({ hasText: "删除「" + name + "」" });
        await dialog.getByRole("button", { name: cancel ? /^取\s*消$/ : /^删\s*除$/ }).click();
        if (!cancel) await card(name).waitFor({ state: "hidden" });
        else await dialog.waitFor({ state: "hidden" });
    };
    await selectTab("场景");
    await remove("共享场景", true); assert.equal(deletes.length, 0);
    await cast.getByText("影响查询失败，点击重试").waitFor();
    const beforeRetry = impactRequests;
    await cast.getByText("影响查询失败，点击重试").click();
    await page.waitForFunction(() => document.querySelector("[data-studio-cast-restyle]")?.textContent.includes("影响查询失败"));
    assert.ok(impactRequests > beforeRetry);
    // Archive is a real server-side lock. Explain it without automatically
    // reopening the episode or disabling unrelated shared asset deletion.
    const setArchived = async archived => {
        const {production} = await get("/drama/episodes/ep1/production");
        const res = await fetch(backend + "/drama/episodes/ep1/production/ops", {
            method: "POST", headers: {"Authorization":"Bearer studio-delete-fixture","content-type":"application/json"},
            body: JSON.stringify({operationId: "fixture-archive-" + archived, expectedRevision: production.revision, ops: [{type:"set_archived", archived}]}),
        });
        assert.equal(res.status, 200, await res.text());
        await page.reload();
        await page.getByRole("button", { name: "项目资产", exact: true }).click();
        await page.getByRole("button",{name:"资产库",exact:true}).click();
        await selectTab("场景");
    };
    await setArchived(true);
    await card("分集场景").first().click();
    await cast.locator("[data-studio-cast-delete-reason]").waitFor();
    assert.equal(await cast.locator("[data-studio-cast-delete]").isDisabled(), true);
    assert.match(await cast.locator("[data-studio-cast-delete-reason]").innerText(), /第 1 集已归档/);
    await remove("共享场景");
    await setArchived(false);
    await remove("分集场景");
    await selectTab("道具");
    await remove("共享道具");
    await card("分集道具").first().click();
    assert.equal(await cast.locator("[data-studio-cast-delete]").isEnabled(), true, "stale pending status cannot prevent backend-validated deletion");
    await remove("分集道具");
    assert.equal(deletes.length, 4);
    assert.ok(deletes.every(x => x.body.strictRevision === true && x.body.operations.length === 1 && x.body.operations[0].type === "delete_node"));
    assert.deepEqual(deletes.map(x => x.path), ["/canvas/projects/"+shared+"/ops", "/canvas/projects/canvas1/ops", "/canvas/projects/"+shared+"/ops", "/canvas/projects/canvas1/ops"]);
    const sharedSource = (await get("/canvas/projects/"+shared+"/production")).production.draft.director.source;
    const epSource = (await get("/drama/episodes/ep1/production")).production.draft.director.source;
    assert.deepEqual(sharedSource.asset_plan.map(row => row.id), ["LIB_character"]);
    assert.equal(epSource.scene_registry.length, 0); assert.equal(epSource.asset_plan.length, 0);
    await page.reload(); await page.getByRole("button", { name: "项目资产", exact: true }).click();
    await selectTab("场景"); assert.equal(await card("共享场景").count(), 0); assert.equal(await card("分集场景").count(), 0);
    await selectTab("道具"); assert.equal(await card("共享道具").count(), 0); assert.equal(await card("分集道具").count(), 0);
    assert.deepEqual(errors, []);
    console.log("PASS Studio actual browser + real HTTP SQLite: cancel, impact failure/retry, archived reason, stale pending deletion, four deletes by owner, reload");
} finally {
    await browser?.close(); await server.close();
    if (child.connected) { const exited = once(child, "exit"); child.disconnect(); await exited; }
    await fs.rm(dir, { recursive: true, force: true });
}
