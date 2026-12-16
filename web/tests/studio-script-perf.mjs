import assert from "node:assert/strict";

// node tests/studio-refresh.mjs --script-perf [--dark]. Real Studio under StrictMode, isolated HTTP fixtures.
// Log latency for comparison on the same machine. Assert the work performed rather than frame timings.
export async function checkScriptEditing(page, origin, theme) {
    await checkEpisodePriority(page, origin, theme);
    const shots = Array.from({ length: 360 }, (_, i) => ({
        id: "S" + i, scene_id: "scene-" + Math.floor(i / 12), duration_frames: 48, action: "低头看信 " + i,
        title: "雪院 " + i, camera: { framing: "CU", movement: "缓推" }, sourceQuote: "夜雪第" + i + "句",
        dialogues: [{ speaker: "侍女", text: "夜雪第" + i + "句" }],
    }));
    const segments = Array.from({ length: 120 }, (_, i) => ({
        id: "A" + i, shot_ids: shots.slice(i * 3, i * 3 + 3).map(shot => shot.id),
    }));
    const source = { shots, segments, fps_num: 24, fps_den: 1 };
    const production = { episodeId: "ep0", revision: 1, draft: { director: { source } } };
    const chapter = { id: "ch0", chapterIndex: 1, title: "雪夜", revision: 1, body: shots.map(s => s.sourceQuote).join("。\n") };
    const edits = [];
    let reread = false;
    await page.route("**/drama/episodes/ep0/**", route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/chapters")) return route.fulfill({ json: { ok: true, chapters: [chapter] } });
        if (path.endsWith("/production/ops") && req.method() === "POST") {
            const { ops } = req.postDataJSON();
            edits.push(...ops);
            if (ops[0].type === "patch_director_source") Object.assign(shots.find(s => s.id === ops[0].id), ops[0].patch);
            if (ops[0].type === "update_shot_dialogue") {
                shots[20].dialogues[0].text = ops[0].text;
                // An independent update arriving in the same snapshot must not be hidden by row reuse.
                shots[90].dialogues[0].text = "另一场的回读台词";
            }
            production.revision++;
            return route.fulfill({ json: { ok: true, production } });
        }
        if (path.endsWith("/production") && req.method() === "GET") {
            if (production.revision > 1) reread = true;
            return route.fulfill({ json: { ok: true, production } });
        }
        return route.fallback();
    });
    await page.addInitScript(() => {
        // Take snapshots between interactions, outside the timed interval. Compare the rendered
        // props of each shot's button so the test also detects rebuilding rows without DOM changes.
        let root, previous = new Map(), start, save;
        window.shotTimings = [];
        for (const event of ["click", "input"]) document.addEventListener(event, e => {
            if (e.target.closest("[data-studio-script-shot], [data-studio-chapter-body]")) start = performance.now();
        }, true);
        document.addEventListener("blur", e => {
            if (e.target.matches?.('[data-studio-shot-field="action"] textarea')) {
                save = { start: performance.now(), text: e.target.value };
            }
        }, true);
        window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
            supportsFiber: true, renderers: new Map(),
            inject(renderer) { this.renderers.set(1, renderer); return 1; },
            onCommitFiberUnmount() {},
            onCommitFiberRoot(_id, next) {
                if (next.containerInfo?.id !== "root") return;
                root = next;
                if (start != null) window.shotTimings.push(performance.now() - start);
                start = null;
                if (save && document.querySelector('[data-studio-script-shot="S20"]')?.textContent.includes(save.text)) {
                    window.shotTimings.push(performance.now() - save.start);
                    save = null;
                }
            },
        };
        window.snapshotShots = () => {
            const current = new Map();
            function visit(node) {
                for (; node; node = node.sibling) {
                    const id = node.memoizedProps?.["data-studio-script-shot"];
                    if (id) current.set(id, node.memoizedProps);
                    else visit(node.child);
                }
            }
            visit(root.current);
            if (!current.size) throw new Error("No screenplay buttons in the React tree");
            const changed = [...current.keys()].filter(id => previous.get(id) !== current.get(id));
            previous = current;
            return changed;
        };
    });
    const snapshot = () => page.evaluate(() => window.snapshotShots());
    const report = async (step, changed, samples) => {
        const times = await page.evaluate(() => window.shotTimings.splice(0));
        times.sort((a, b) => a - b);
        assert.equal(times.length, samples, step);
        const median = (times[Math.floor((samples - 1) / 2)] + times[Math.floor(samples / 2)]) / 2;
        console.log(JSON.stringify({ theme, step, shots: shots.length, changed: changed.length, samples, medianEventToCommitMs: +median.toFixed(1) }));
    };
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    const shot = i => page.locator('[data-studio-script-shot="S' + i + '"]');
    const action = page.locator('[data-studio-shot-field="action"] textarea');
    await shot(0).click();
    await action.waitFor();
    assert.ok(await page.locator('[data-studio-shot-field="transition"] select').isDisabled());
    assert.equal((await snapshot()).length, shots.length);
    await page.evaluate(() => window.shotTimings.splice(0));
    const switched = [], order = [1, 4, 8, 12, 13, 14, 17, 18, 20];
    for (const i of order) {
        await shot(i).click();
        assert.equal(await action.inputValue(), shots[i].action);
        assert.equal(await page.locator("[data-studio-source-text] mark").textContent(), shots[i].sourceQuote);
        assert.equal(await shot(i).getAttribute("aria-current"), "true");
        switched.push(await snapshot());
    }
    await report("selection", switched.flat(), order.length);
    assert.ok(await page.locator('[data-studio-shot-field="transition"] select').isEnabled());
    await page.locator("[data-studio-chapter-edit-open]").click();
    const body = page.locator("textarea[data-studio-chapter-body]");
    const saveChapter = page.locator("[data-studio-chapter-save]");
    await body.press("Control+End");
    assert.ok(await saveChapter.isDisabled());
    await snapshot();
    await body.pressSequentially("chapter-note");
    assert.equal(await body.inputValue(), chapter.body + "chapter-note");
    const typed = await snapshot();
    await report("chapter typing", typed, 12);
    assert.ok(await saveChapter.isEnabled());
    assert.ok(await page.locator("[data-studio-chapter-row]").getByText("未保存", { exact: true }).isVisible());
    await body.press("Escape");
    await body.waitFor({ state: "hidden" });
    assert.deepEqual(edits, []);
    await snapshot();
    await action.fill("打开书信");
    await action.blur();
    await shot(20).getByText("打开书信").waitFor();
    assert.deepEqual(edits, [{ type: "patch_director_source", entity: "shot", id: "S20", patch: { action: "打开书信" } }]);
    const saved = await snapshot();
    await report("save", saved, 1);
    assert.ok(reread, "save must refresh the confirmed production");
    await shot(20).press("Enter");
    assert.equal(await action.count(), 0);
    await shot(20).press("Space");
    assert.equal(await action.inputValue(), "打开书信");
    assert.equal(await shot(20).getAttribute("aria-current"), "true");
    const dialogue = page.locator('[data-studio-shot-dialogue-text="0"]');
    await dialogue.fill("新对白");
    await dialogue.press("Control+Enter");
    await shot(20).getByText("新对白").waitFor();
    await shot(90).getByText("另一场的回读台词").waitFor();
    assert.deepEqual(edits.slice(1), [{ type: "update_shot_dialogue", shotId: "S20", dialogueIndex: 0, text: "新对白" }]);
    assert.equal(typed.length, 0, "typing in the chapter modal must leave the screenplay alone");
    assert.deepEqual(saved, ["S20"]);
    order.forEach((id, i) => assert.deepEqual(switched[i], ["S" + (order[i - 1] ?? 0), "S" + id]));
}

// Hold two other episode drafts. The requested script must be usable before either
// arrives, while an explicit switch to a held draft must wait for that owner.
async function checkEpisodePriority(page, origin, theme) {
    const paths = /\/drama\/(?:projects\/demo\/(episodes|version-durations)|episodes\/(ep\d+)\/production)(?:\?|$)/;
    const episodes = [21, 22, 23].map(i => ({
        id: "ep" + i, canvasId: "canvas" + i, episodeNumber: i + 1, title: "Episode " + i, fullPlot: "A scene",
    }));
    const slow = Promise.withResolvers(), next = Promise.withResolvers();
    const reads = [];
    const handler = async route => {
        const [, resource, id] = paths.exec(route.request().url());
        if (resource === "episodes") return route.fulfill({ json: { ok: true, episodes } });
        if (resource === "version-durations") return route.fulfill({ json: { ok: true, durations: {} } });
        reads.push(id);
        if (id === "ep21") await slow.promise;
        if (id === "ep22") await next.promise;
        const segments = id === "ep21" ? [{ id: "late", shot_ids: [id] }] : [];
        const source = { shots: [{ id, scene_id: "scene", action: id, duration_frames: 48 }], segments };
        await route.fulfill({ json: { ok: true, production: {
            episodeId: id, revision: 1, publishedVersion: id === "ep21" ? 0 : 1, draft: { director: { source } },
        } } });
    };
    await page.route(paths, handler);
    try {
        const shot = id => page.locator('[data-studio-script-shot="' + id + '"]');
        const tab = name => page.getByRole("navigation", { name: "制作台视图" }).getByRole("button", { name, exact: true });
        await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep23&theme=" + theme);
        await shot("ep23").click();
        assert.equal(await page.locator('[data-studio-shot-field="action"] textarea').inputValue(), "ep23");
        assert.equal(await page.locator('[data-studio-status-grid]').getAttribute("aria-busy"), "true");
        assert.equal(await page.locator('[data-studio-capsule]').count(), 0);
        await page.getByRole("button", { name: /Episode 22/ }).click();
        await page.waitForURL("**/*episodeId=ep22*");
        await page.locator('section [role="status"][aria-busy="true"]').waitFor();
        assert.equal(await shot("ep23").count(), 0);
        next.resolve();
        await shot("ep22").waitFor();
        await tab("待处理").click();
        await page.locator('[data-studio-inbox][aria-busy="true"]').waitFor();
        assert.equal(await page.getByText("一切顺利", { exact: true }).count(), 0);
        slow.resolve();
        await page.locator('[data-studio-inbox]:not([aria-busy="true"])')
            .getByText("第 22 集视频提示词待审阅", { exact: true }).waitFor();
        await tab("制作").click();
        await shot("ep22").waitFor();
        await page.locator('[data-studio-status-grid][aria-busy="false"]').waitFor();
        assert.equal(await shot("ep21").count(), 0);
        for (const id of ["ep21", "ep22", "ep23"]) assert.equal(reads.filter(key => key === id).length, 1, id);
    } finally {
        slow.resolve();
        next.resolve();
        await page.unroute(paths, handler);
    }
}
