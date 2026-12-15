import assert from "node:assert/strict";

const source = {
    shots: [{ id: "S1", duration_frames: 48, visual: "镜头一" }, { id: "S2", duration_frames: 48, visual: "镜头二" }],
    segments: [{ id: "A1", shot_ids: ["S1"], title: "片段甲" }, { id: "A2", shot_ids: ["S2"], title: "片段乙" }],
};
const currentKey = id => "video:" + id;
const nodes = ["A1", "A2"].map(id => ({
    id: "node-" + id, type: "minimax-h3:video", metadata: { segments: [{
        id: "same-local-id", status: "success", duration: 2, prompt: "镜头准备好",
        productionClipProjection: { targetId: id }, resultStorageKey: currentKey(id),
        results: [{ storageKey: currentKey(id) }, ...(id === "A1" ? [{ storageKey: "video:kept-no-log" }] : [])],
    }] },
}));
const log = (id, time) => ({
    id: "log-" + id, nodeId: "node-" + id, segmentId: "same-local-id", projectId: "canvas0",
    status: "success", platform: "minimax-h3", model: "MODEL-" + id, startedAt: time,
    outputs: [{ mimeType: "video/mp4", storageKey: currentKey(id), durationMs: id === "A1" ? 1500 : 4500 }],
});

export async function checkStudioVersionOwnership(page, origin, theme) {
    const reads = [];
    const logs = [log("A2", "2026-01-03T10:00:00Z"), log("A1", "2026-01-02T10:00:00Z")];
    await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.pathname === "/drama/projects/demo/episodes") return route.fulfill({ json: { ok: true, episodes: [{
            id: "ep0", canvasId: "canvas0", episodeNumber: 1, title: "第 1 集", fullPlot: "测试剧情",
        }] } });
        if (url.pathname.endsWith("/segment-video-models")) return route.fulfill({ json: { ok: true, models: {}, explicit: {} } });
        if (url.pathname === "/drama/episodes/ep0" || url.pathname === "/canvas/projects/canvas0") {
            reads.push(url.pathname);
            return route.fulfill({ json: { ok: true, canvas: { nodes }, project: { nodes } } });
        }
        if (url.pathname === "/drama/episodes/ep0/production") {
            reads.push(url.pathname);
            return route.fulfill({ json: { ok: true, production: { episodeId: "ep0", revision: 1, draft: { director: { source } } } } });
        }
        if (url.pathname === "/generation-logs") {
            reads.push(url.pathname + url.search);
            const filter = url.searchParams.get("nodeId");
            return route.fulfill({ json: { ok: true, logs: filter ? logs.filter(row => row.nodeId === filter) : logs } });
        }
        if (url.pathname.startsWith("/media/")) return route.fulfill({ status: 404 });
        return route.fallback();
    });
    await page.goto(origin + "/tests/studio-version-ownership.html?dramaId=demo&episodeId=ep0&theme=" + theme, { waitUntil: "commit" });
    await page.locator('[data-studio-panel="script"]').waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "分镜", exact: true }).click();
    const open = async (n, id) => {
        await page.getByRole("button", { name: "打开第 " + n + " 段" }).click();
        const version = page.locator('[data-studio-version="log-' + id + '"]');
        await version.getByText("当前", { exact: true }).waitFor();
        return version;
    };
    const first = await open(1, "A1");
    assert.equal(await page.locator('[data-studio-version="log-A2"]').count(), 0, "第一段不能预览另一节点的同 ID Clip 产物");
    assert.ok((await first.innerText()).includes("1.5 秒"));
    await page.locator('[data-studio-version="canvas:video:kept-no-log"]').getByText("画布留存", { exact: true }).waitFor();
    await page.getByRole("button", { name: "关闭", exact: true }).last().click();
    const second = await open(2, "A2");
    assert.equal(await page.locator('[data-studio-version="log-A1"]').count(), 0);
    assert.ok((await second.innerText()).includes("4.5 秒"));
    assert.equal(reads.filter(path => path === "/drama/episodes/ep0").length, 1);
    assert.equal(reads.filter(path => path === "/drama/episodes/ep0/production").length, 1);
    assert.equal(reads.filter(path => path === "/canvas/projects/canvas0").length, 0);
    assert.deepEqual(reads.filter(path => path.includes("mediaDuration=true")).map(path => new URL(path, origin).searchParams.get("nodeId")), ["node-A1", "node-A2"]);
    console.log("Studio result history uses the already-read episode canvas and production; each node owns its own versions/duration.");
}
