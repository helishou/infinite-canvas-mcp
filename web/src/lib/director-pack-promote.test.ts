import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import localforage from "localforage";

import { packReferenceKey } from "./director-pack-retry";
import { buildDirectorPack, segmentFromShotGroup, toPackShot } from "./director-pack";

const saved = new Map<string, unknown>();
const makeStore = localforage.createInstance;
localforage.createInstance = ((options: { storeName?: string }) => {
    if (options.storeName !== "director_pack_h3_writes_v1") return makeStore(options);
    return {
        getItem: async (key: string) => structuredClone(saved.get(key) ?? null),
        setItem: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)); return value; },
        removeItem: async (key: string) => { saved.delete(key); },
    };
}) as typeof localforage.createInstance;

const { promoteImportedPack } = await import("./director-pack-promote");
localforage.createInstance = makeStore;

const episode = { id: "ep", dramaId: "drama", title: "测试集", canvasId: "canvas" } as Parameters<typeof promoteImportedPack>[0]["episode"];
const options = { packName: "Test", refs: false, prompts: true };
const imageBytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const imageRole = "scene" as const;
const imageKey = packReferenceKey({ dramaId: "drama", episodeId: "ep", segmentId: "clip", group: 1, slot: 0, role: imageRole }, imageBytes);
const writtenPrompt = [
    "subject_definitions: <Picture 1> is the courtyard.", "summary: An arrival.", "retention_analysis: Keep the courtyard.",
    "detailed_description: A figure walks into the courtyard.", "overall_soundscape: Footsteps.", "non_diegetic_music: N/A",
].join("\n");
const packFixture = (visual = "人物走入庭院", withRefs = false) => {
    const segment = segmentFromShotGroup({ index: 1, id: "clip", prompt: withRefs ? writtenPrompt : "Plan", durationSec: 2, fps: 24, start: 0 });
    const pack = buildDirectorPack({
        title: "Retry", output: { width: 1920, height: 1080, fps: 24, continuityEnabled: false, continuityOverlapFrames: 0 },
        segments: [segment], shots: [toPackShot({ title: "入场", visual }, segment.id, 0, "庭院", 48)],
    });
    if (withRefs) pack.groups[0].images = [{ name: "Picture1.png", bytes: imageBytes, role: imageRole }];
    return pack;
};

function installBackend(context: TestContext, mode: "dropped" | "committed" | "rejected") {
    saved.clear();
    let revision = 1;
    let publishedVersion = 0;
    let canvasRevision = 7;
    let source: Record<string, unknown> = {};
    let canvasId = episode.canvasId;
    let committed = false;
    let h3Input: Record<string, unknown> = { referenceBindings: [] };
    const commit = (body: { operations: Array<{ patch: Record<string, unknown> }> }) => {
        committed = true;
        canvasRevision++;
        h3Input = body.operations[0].patch;
        source = { ...source, segments: (source.segments as Array<Record<string, unknown>>).map(segment => ({ ...segment, state: {
            promptStatus: "ready", references: (h3Input.referenceBindings as object[]).map(ref => ({ ...ref, sent: true })),
        } })) };
    };
    let attempts = 0;
    const calls: string[] = [];
    const writes: Array<Record<string, unknown>> = [];
    const replies = () => ({ ok: true, production: {
        episodeId: episode.id, revision, publishedVersion,
        draft: { director: { sourceHash: "source-hash", source } }, published: publishedVersion ? {} : null,
    } });
    context.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        const route = new URL(url).pathname;
        const method = init?.method ?? "GET";
        calls.push(`${method} ${route}`);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (route.endsWith("/acquire")) return Response.json({ lease: { owned: true, expiresAt: Date.now() + 600_000 } });
        if (route === "/canvas/assets" && method === "GET") return Response.json({ ok: true, assets: [{
            id: "imported-scene", kind: "image", dramaId: "drama", data: { storageKey: imageKey.storageKey },
            metadata: { directorPackRef: imageKey.operationId, sharedAssetSource: { dramaId: "drama", assetId: "imported-scene" } },
        }] });
        if (route.startsWith("/media/") && decodeURIComponent(route).includes(imageKey.storageKey)) return new Response(imageBytes);
        if (route === "/drama/episodes/ep") return Response.json({ ok: true, episode: { ...episode, canvasId } });
        if (route === "/drama/episodes/ep/production") return Response.json(replies());
        if (route === "/drama/episodes/ep/production/ops") {
            const next = body.ops[0].director.source;
            source = { ...next, segments: next.segments.map((segment: object) => ({ ...segment, state: { references: [] } })) };
            revision++;
            return Response.json(replies());
        }
        if (route.endsWith("/production/publish")) {
            revision++;
            publishedVersion++;
            return Response.json(replies());
        }
        if (route.endsWith("/sync-clips")) {
            revision++;
            return Response.json(replies());
        }
        if (route === "/canvas/projects/canvas") return Response.json({ ok: true, project: {
            revision: canvasRevision, nodes: [{ id: "h3", metadata: { segments: [{
                id: "h3-clip", taskMode: "ref2va", productionClipProjection: { targetId: "clip" }, ...h3Input,
            }] } }], connections: [],
        } });
        if (route === "/canvas/projects/canvas/ops") {
            writes.push(body);
            assert.equal(body.strictRevision, true);
            assert.equal(body.baseRevision, body.expectedRevision);
            if (body.expectedRevision !== canvasRevision) return Response.json({ ok: false, code: "REVISION_CONFLICT" }, { status: 409 });
            if (attempts++ === 0) {
                if (mode === "rejected") return Response.json({ ok: false, error: "Invalid H3 input" }, { status: 400 });
                if (mode === "committed") commit(body);
                throw new TypeError("simulated lost response");
            }
            commit(body);
            return Response.json({ ok: true, operationId: body.operationId });
        }
        if (route.startsWith("/canvas/projects/canvas/ops/") && route.endsWith("/receipt")) {
            assert.equal(decodeURIComponent(route.split("/").at(-2)!), writes[0]?.operationId);
            return Response.json({ ok: true, committed });
        }
        assert.fail(`unexpected request ${method} ${route}`);
    });
    return { calls, writes, editProduction: () => revision++, editCanvas: () => canvasRevision++, rebind: () => { canvasId = "other"; } };
}

const submit = (pack = packFixture(), override = options) => promoteImportedPack({ episode, pack, options: override });

test("断网且未提交：只重放原 H3 命令，分镜、发布和同步都不重做", async t => {
    const { calls, writes } = installBackend(t, "dropped");
    const withRefs = { ...options, refs: true };
    await assert.rejects(submit(packFixture(undefined, true), withRefs), /重新提交这个包/);
    assert.equal(saved.size, 1);
    const alteredImages = packFixture(undefined, true);
    alteredImages.groups[0].images[0].bytes = Uint8Array.of(...imageBytes, 1);
    await assert.rejects(submit(alteredImages, withRefs), /拒绝覆盖/);
    assert.deepEqual(await submit(packFixture(undefined, true), withRefs), { clips: 1, shots: 1, uploaded: 1, drafts: 0 });
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0]);
    assert.equal(saved.size, 0);
    for (const suffix of ["/canvas/assets", "/production/ops", "/production/publish", "/sync-clips", "/receipt"]) {
        assert.equal(calls.filter(path => path.endsWith(suffix)).length, 1, suffix);
    }
});

test("提交成功但丢响应：查回执并回读，不再写画布", async t => {
    const { calls, writes, editProduction, editCanvas } = installBackend(t, "committed");
    await assert.rejects(submit(), /重新提交这个包/);
    editProduction();
    editCanvas();
    assert.equal((await submit()).clips, 1);
    assert.equal(writes.length, 1);
    assert.equal(calls.filter(path => path.endsWith("/receipt")).length, 1);
    assert.equal(saved.size, 0);
});

test("不同包或导入选项：非空分集仍拒绝覆盖", async t => {
    const { calls, writes } = installBackend(t, "dropped");
    await assert.rejects(submit(), /重新提交这个包/);
    await assert.rejects(submit(packFixture("已更换的镜头")), /拒绝覆盖/);
    await assert.rejects(submit(packFixture(), { ...options, refs: true }), /拒绝覆盖/);
    assert.equal(calls.filter(path => path.endsWith("/receipt")).length, 0);
    assert.equal(writes.length, 1);
});

test("未提交且已有制作稿编辑：不重放", async t => {
    const { writes, editProduction } = installBackend(t, "dropped");
    await assert.rejects(submit(), /重新提交这个包/);
    editProduction();
    await assert.rejects(submit(), /制作稿在导入后已修改/);
    assert.equal(writes.length, 1);
});

test("分集画布改绑：不重放", async t => {
    const { calls, writes, rebind } = installBackend(t, "dropped");
    await assert.rejects(submit(), /重新提交这个包/);
    rebind();
    await assert.rejects(submit(), /原分集、画布或发布版本已变化/);
    assert.equal(writes.length, 1);
    assert.equal(calls.filter(path => path.endsWith("/receipt")).length, 0);
});

test("画布版本冲突：仍使用冻结基线且不覆盖；后续不再反复提交", async t => {
    const { writes, editCanvas } = installBackend(t, "dropped");
    await assert.rejects(submit(), /重新提交这个包/);
    editCanvas();
    await assert.rejects(submit(), /后台已拒绝原写入/);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0]);
    await assert.rejects(submit(), /拒绝覆盖/);
    assert.equal(writes.length, 2);
});

test("确定性 400：不会把无效输入标成可重复恢复", async t => {
    const { writes } = installBackend(t, "rejected");
    await assert.rejects(submit(), /后台已拒绝原写入/);
    assert.equal(saved.size, 0);
    await assert.rejects(submit(), /拒绝覆盖/);
    assert.equal(writes.length, 1);
});
