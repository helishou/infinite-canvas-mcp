import assert from "node:assert/strict";

// Via studio-refresh.mjs --settings. Keep the Studio shell, buttons, API client
// and mutation payloads real; route all service traffic into the test fixture.
export async function checkStudioSettings(page, origin, theme, episodes) {
    const writes = [];
    let rules = {}, rulesVersion = 1;
    const formalWrites = [];
    const rows = Object.fromEntries(episodes.map(({ id }) => [id, {
        revision: 7, episodeId: id, draft: { settings: {}, director: { source: {
            shots: [], segments: [],
            asset_cards: ["character", "scene", "prop", "unsupported"].map(kind => ({ id: id + "-" + kind, asset_kind: kind })),
        } } },
    }]));
    await page.route("**/drama/**", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.pathname === "/drama/demo/planning") {
            if(request.method()==="PATCH"){
                const payload=request.postDataJSON();
                assert.equal(payload.expectedUpdatedAt,"rule-"+rulesVersion);
                formalWrites.push(payload.directingRules);
                rules=payload.directingRules;rulesVersion++;
            }
            return route.fulfill({json:{ok:true,directingRules:rules,updatedAt:"rule-"+rulesVersion}});
        }
        if (url.pathname === "/drama/projects/demo") return route.fulfill({json:{ok:true,drama:{id:"demo",name:"Studio Demo",isDrama:true,createdAt:"2026-01-01"}}});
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
    assert.match(await page.locator("[data-studio-queue-bar]").innerText(), /运行中\s*1\s*等待中\s*2\s*已完成\s*8/);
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
    await checkTouchSettings(page, theme, formalWrites);
}

// Keep the desktop interactions above. Exercise the same settings in a short
// touch viewport, including the actual shell, fixed queue and portal dialog.
async function checkTouchSettings(page, theme, formalWrites) {
    const pane = page.locator("[data-studio-settings]");
    const save = pane.locator("[data-studio-settings-save]");
    const updates = [];
    await page.route("**/drama/demo/pipeline/options?*", route => {
        updates.push(route.request().postDataJSON().options);
        return route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/skill-market/skills?*", route => route.fulfill({ json: {
        ok: true, data: [{ name: "test-shot", title: "分镜测试", installed: true }],
    } }));
    await page.route("**/api/skill-market/detail?*", route => route.fulfill({ json: {
        ok: true, data: { content: "一段示例描述。".repeat(80) },
    } }));
    const checkWidth = () => pane.evaluate(el => {
        const inFrame = item => {
            const { left, right, width } = item.getBoundingClientRect();
            return !width || (left >= 0 && right <= innerWidth + 1);
        };
        const issues = [];
        if (el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1) issues.push("horizontal scroll");
        for (const item of el.querySelectorAll("button,input,textarea,select")) {
            if (!inFrame(item)) issues.push(item.outerHTML.slice(0, 120));
        }
        for (const select of el.querySelectorAll("[data-studio-model-select]")) {
            if (select.clientWidth < 110) issues.push(select.outerHTML.slice(0, 120));
        }
        for (const ticks of el.querySelectorAll("[data-studio-tick-track] + div")) {
            const labels = [...ticks.children].map(item => item.getBoundingClientRect());
            if (labels.some((rect, i) => i && rect.left < labels[i - 1].right)) issues.push(ticks.innerText);
        }
        return issues;
    });
    for (const [width, height, short] of [[320, 503, 288], [390, 844, 430]]) {
        const tag = theme + " " + width;
        await page.setViewportSize({ width, height });
        await page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: "设置" }).tap();
        await pane.waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.deepEqual(await checkWidth(), [], tag);
        // M10.11 replaces the old local-only segment buttons and intensity
        // slider with versioned project/episode formal rules. Exercise the real
        // current controls and verify the separate persisted receipt.
        const formal=pane.locator("[data-studio-directing-rules]");
        const mode=formal.getByLabel("剧情段时长模式",{exact:true});
        await mode.selectOption("range");
        const range=formal.getByLabel("单独设置段时长范围（秒）");
        await range.setChecked(true);
        await formal.getByLabel("最短段时长").fill("6");
        await formal.getByLabel("最长段时长").fill(String(width===320?12:14));
        await formal.getByLabel("表演强度",{exact:true}).fill("2");
        await formal.getByRole("button",{name:"保存正式规则",exact:true}).tap();
        await formal.getByText(/正式规则已保存/).waitFor();
        assert.deepEqual(formalWrites.splice(0),[{segmentMode:"range",segmentRange:{min:6,max:width===320?12:14},performanceIntensity:2}],tag+" formal rule save");
        await pane.locator('[data-studio-skill="storyboard"]').getByRole("button", { name: /选择技能|更换/ }).tap();
        const modal = page.locator("[data-studio-skill-modal]");
        await modal.getByText("分镜测试", { exact: true }).tap();
        const preview = modal.locator("[data-studio-skill-preview]");
        await modal.locator("[data-studio-skill-use]:enabled").waitFor();
        // Ant animates the modal with a scale transform. Check the real layout width,
        // not the transient onscreen width while the opening animation runs.
        assert.ok(await preview.evaluate(el => el.offsetWidth) >= width - 80, tag + " skill text");
        assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await modal.locator("[data-studio-skill-use]").tap();
        await modal.waitFor({ state: "hidden" });
        assert.equal(await pane.locator('[data-studio-settings-section="voice-library"]').count(), 0, tag + " voice library moved out of settings");
        assert.equal(await pane.getByRole("button", { name: "添加音色", exact: true }).count(), 0);
        await pane.locator("[data-studio-redo-toggle]").tap();
        assert.deepEqual(await checkWidth(), [], tag + " expanded");
        const hook = pane.getByPlaceholder("前3秒如何抓住观众");
        await hook.tap();
        await page.setViewportSize({ width, height: short });
        // Resize simulates a keyboard reducing the available space. Neither
        // scroll the input into view nor let locator.tap auto-scroll the save.
        await page.waitForFunction(el => {
            if (document.activeElement !== el) return false;
            const { top, bottom, x, width } = el.getBoundingClientRect();
            return [top + 1, bottom - 1].every(y => document.elementFromPoint(x + width / 2, y) === el);
        }, await hook.elementHandle());
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.insertText(tag);
        assert.equal(await hook.inputValue(), tag);
        if (width === 320) {
            // Deliberately open the short queue with the keyboard-sized viewport still active.
            const queue = page.locator("[data-studio-queue-toggle]");
            await queue.tap();
            assert.equal(await queue.getAttribute("aria-expanded"), "true", tag + " queue expands");
            const panel = page.locator("[data-studio-queue-panel]");
            await panel.locator('[data-studio-queue-row="pipeline:script-1"]').waitFor();
            assert.deepEqual(await panel.evaluate(el => {
                const { x, width } = el.getBoundingClientRect();
                return [x, width];
            }), [0, width], tag + " full-width queue");
            assert.ok(await save.evaluate(el => {
                const r = el.getBoundingClientRect();
                return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }), tag + " queue must leave the sticky Save reachable");
        }
        const box = await save.boundingBox();
        const sent = page.waitForResponse("**/drama/demo/pipeline/options?*");
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await sent;
        await pane.locator("[data-studio-settings-save]:disabled").waitFor();
        assert.equal(updates.length, 1, tag + " saved once");
        const options = updates.pop();
        assert.equal(options.textSkills.storyboard.name, "test-shot");
        await page.setViewportSize({ width, height });
        await page.reload();
        await page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name: "设置" }).tap();
        assert.equal(await hook.inputValue(), tag);
        const readback=pane.locator("[data-studio-directing-rules]");
        await readback.getByLabel("剧情段时长模式",{exact:true}).waitFor();
        assert.equal(await readback.getByLabel("剧情段时长模式",{exact:true}).inputValue(),"range");
        assert.equal(await readback.getByLabel("最短段时长").inputValue(),"6");
        assert.equal(await readback.getByLabel("最长段时长").inputValue(),String(width===320?12:14));
        assert.equal(await readback.getByLabel("表演强度",{exact:true}).inputValue(),"2");
        console.log(tag, "Studio settings: touch controls, skill preview, edit and save at", short, "px, reload");
    }
}
