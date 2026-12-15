import assert from "node:assert/strict";

// Via studio-refresh.mjs --settings. Keep the Studio shell, buttons, API client
// and mutation payloads real; route all service traffic into the test fixture.
export async function checkStudioSettings(page, origin, theme, episodes) {
    const writes = [];
    const rows = Object.fromEntries(episodes.map(({ id }) => [id, {
        revision: 7, episodeId: id, draft: { director: { source: {
            shots: [], segments: [],
            asset_cards: ["character", "scene", "prop", "unsupported"].map(kind => ({ id: id + "-" + kind, asset_kind: kind })),
        } } },
    }]));
    await page.route("**/drama/**", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.pathname === "/drama/projects/demo/episodes") return route.fulfill({ json: { ok: true, episodes } });
        if (url.pathname === "/drama/demo/pipeline/status") return route.fulfill({ json: {
            ok: true, pipelineState: "running", pipeline: { status: "running" },
            jobs: [{ id: "script-1", stage: "script", kind: "script", episodeId: "ep0", status: "running" }],
            jobCounts: { running: 1, queued: 2, succeeded: 8 },
        } });
        const match = /^\/drama\/episodes\/(ep[01])\/production(\/ops)?$/.exec(url.pathname);
        if (!match) return route.fallback();
        const production = rows[match[1]];
        if (match[2] && request.method() === "POST") {
            const { expectedRevision, ops } = request.postDataJSON();
            writes.push({ id: match[1], expectedRevision, ops });
            production.revision++;
        }
        return route.fulfill({ json: { ok: true, production } });
    });
    await page.setViewportSize({ width: 1366, height: 840 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.getByLabel("切换剧目").waitFor();
    page.setDefaultTimeout(6000);
    const queue = page.locator("[data-studio-queue-toggle]");
    await queue.click();
    await page.getByRole("tablist", { name: "队列筛选" }).getByRole("tab", { name: "进行中" }).click();
    await page.locator('[data-studio-queue-row="pipeline:script-1"]').waitFor();
    assert.match(await page.locator("[data-studio-queue-bar]").innerText(), /运行中\s*1\s*排队\s*2\s*已完成\s*8/);
    await queue.click();
    const settings = page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: "设置" });
    await settings.click();
    const select = option => page.locator('[data-studio-reference-layout-option="' + option + '"]');
    const apply = page.locator("[data-studio-reference-layout-apply]");
    const note = page.locator("[data-studio-reference-layout-note]");
    await select("auto").click();
    await apply.click();
    await note.waitFor();
    assert.match(await note.innerText(), /2 集共 6 张/);
    const changes = (expectedRevision, layouts) => episodes.map(({ id }) => ({
        id, expectedRevision, ops: Object.entries(layouts).map(([kind, view_layout]) => ({
            type: "patch_director_source", entity: "asset_card", id: id + "-" + kind, patch: { view_layout },
        })),
    }));
    assert.deepEqual(writes.splice(0), changes(7, { character: "portrait", scene: "scene", prop: "prop" }));
    await select("turnaround").click();
    await apply.click();
    await note.waitFor();
    assert.match(await note.innerText(), /2 集共 2 张/);
    assert.deepEqual(writes.splice(0), changes(8, { character: "turnaround" }));
    for (const kind of ["角色", "道具", "场景"]) {
        await settings.click();
        await page.locator("[data-studio-redo-toggle]").click();
        const generate = page.locator("[data-studio-regen-one-click]");
        await generate.waitFor();
        assert.match(await generate.innerText(), /一键按当前方案重做（真出图 · 真写回）/);
        assert.equal(await generate.getByRole("button", { name: "一键按当前方案重做" }).count(), 1);
        assert.equal(await page.getByRole("button", { name: /^重做(角色|道具|场景)参考图$/ }).count(), 0);
        await page.getByRole("button", { name: "前往画布手动重做" + kind + "参考图", exact: true }).click();
        const current = page.getByRole("tablist", { name: "设定类型" }).getByRole("tab", { selected: true });
        assert.match(await current.innerText(), new RegExp(kind));
    }
    assert.deepEqual(writes, [], "manually locating an asset never creates work");
    console.log(theme, "Studio: queue, automatic and explicit layouts, manual reference targets");
}
