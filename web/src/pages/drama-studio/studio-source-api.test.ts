import test from "node:test";
import assert from "node:assert/strict";
import { createStudioSourceApi, databaseStudioApi } from "./studio-source-api";
import type { FolderSnapshot } from "@/services/folder-project-api";

const snapshot = {
    sessionId: "s", directory: "F:\\demo", revision: "r",
    project: { id: "demo", title: "Demo", episodes: ["ep"] },
    assets: {},
    episodes: { ep: { id: "ep", title: "第一集", scenes: ["sc"], script: "剧本",
        sceneRecords: { sc: { id: "sc", shots: [{ id: "sh1", duration: 4 }],
            clips: [{ id: "c1", shotIds: ["sh1"] }] } },
        prompts: { c1: "提示词" }, selections: {} } },
    references: [], continuity: {}, files: [],
} as unknown as FolderSnapshot;

test("folder source api derives reads from files and blocks database writes", async () => {
    const api = createStudioSourceApi(snapshot);
    assert.equal(api.kind, "folder");
    const production = await api.fetchEpisodeProduction("ep");
    assert.equal(production.ok, true);
    assert.equal(production.production.episodeId, "ep");
    assert.equal((production.production.draft as any).clipGroups[0]?.prompt, "提示词");
    const project = await api.fetchBackendProject("any");
    assert.equal((project as any).project.id, "demo");
    assert.deepEqual((await api.fetchBackendTasks()).tasks, []);
    await assert.rejects(api.editEpisodeProduction("ep" as any, 1, []), /不会写入数据库/);
    await assert.rejects(api.startCanvasGeneration({} as any), /不会写入数据库/);
    await assert.rejects(api.startCanvasGenerationBatch({} as any), /不会写入数据库/);
    await assert.rejects(api.prepareProductionTargets("ep" as any, 1, [], "op"), /不会写入数据库/);
});

test("without folder snapshot the api is the database implementation", () => {
    assert.equal(createStudioSourceApi(null), databaseStudioApi);
});
