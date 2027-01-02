import assert from "node:assert/strict";

// Real Studio DOM, read-only intercepted HTTP. A six-slot legacy mirror must
// display three current thumbnails and leave the saved Clip/history unchanged.
export async function checkRepeatedReferences(page, origin, theme) {
    const first = ["room", "actor", "dragon"].map((id, index) => ({
        id, assetId: id, subjectId: id, label: id, storageKey: "image:" + id,
        mediaType: "image", role: index ? "character_identity" : "scene", enabled: true, usage: "reference",
    }));
    const refs = [...first, ...first.map(row => ({ ...row, id: row.id + "-copy" }))];
    const clip = { id: "clip", productionClipProjection: { targetId: "seg" }, duration: 6, taskMode: "ref2va",
        prompt: "Use <Picture 4> <Picture 5> <Picture 6>.", referenceBindings: refs, referenceOrder: refs.map(row => row.id) };
    const source = { shots: [{ id: "shot", visual: "室内场景", duration_frames: 144 }], segments: [{ id: "seg", shot_ids: ["shot"] }] };
    await page.route("**/*", async route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (path === "/drama/episodes/ep0/production") return route.fulfill({ json: { ok: true, production: {
            episodeId: "ep0", revision: 1, draft: { director: { source }, clipGroups: [{id:"seg",nodeId:"h3",segmentId:"clip",shotIds:["shot"]}] },
        } } });
        if (path === "/drama/episodes/ep0") return route.fulfill({ json: { ok: true, canvas: {
            id:"canvas0", revision: 1, nodes: [{ id:"h3",type:"minimax-h3:video",metadata:{segments:[clip]} }],
        } } });
        if (path.startsWith("/media/")) return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#456789"/></svg>'});
        return route.fallback();
    });
    await page.goto(origin + "/tests/studio-refresh.html?dramaId=demo&episodeId=ep0&theme=" + theme);
    await page.locator('[data-studio-panel="script"]').waitFor({ timeout: 180000 });
    await page.getByRole("button", {name:"分镜",exact:true}).click();
    const card = page.locator('[data-segment="seg"] [data-studio-segment-refs]');
    await card.locator('[data-studio-segment-ref-open]').first().waitFor();
    const labels = await card.locator('[data-studio-segment-ref-open]').evaluateAll(buttons=>buttons.map(b=>b.getAttribute("aria-label")));
    assert.deepEqual(labels, ["图 1/4","图 2/5","图 3/6"]);
    assert.equal(clip.referenceBindings.length, 6);
    console.log("Studio normalized repeated reference thumbnails:", labels, theme);
}
