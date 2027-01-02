import assert from "node:assert/strict";
import test from "node:test";
import { applyDirectorSourcePatch, changedModelTextIdDiagnostics, productionOperationContract, ref2vaPromptDiagnostics, SHOT_FRAME_VALUES, readShotFraming } from "./production-validation.js";
import { productionEntities } from "./production-entities.js";
import { diagnosticBlocksAction, directorPatchFields, dramaProductionPlanSchema, productionPreflightSchema,productionEditSchema, productionSettingsSchema, resolveSubjectPictureBindingIds, type DirectorProduction, type ProductionDiagnostic } from "./production-contract.js";
import { toolInputSchemas } from "../canvas/schemas.js";

test("all published operation examples use the actual edit contract", () => {
    const contract = productionOperationContract();
    assert.ok(contract.operations.some(operation => operation.type === "adopt_director_fields"));
    for (const item of contract.operations) {
        assert.equal(productionEditSchema.safeParse({ operationId: "example", expectedRevision: 0, ops: [item.example] }).success, true);
    }
    const json = JSON.stringify(contract.jsonSchema);
    assert.ok(json.includes("set_director_brief"));
    assert.ok(json.includes("committed"));
    assert.ok(json.includes("entity"));
    assert.ok(json.includes("restore_archived_scene_results"));
    assert.throws(() => productionOperationContract("invented"), /Unknown/);
});

test("structured camelCase and snake_case asset IDs are allowed while reference descriptions are checked", () => {
    const assetId = "SHARED_production-shared-assets-fixture_library-AST-CHAR-MULI";
    const base = { asset_plan: [{ id: assetId }], asset_cards: [{ id: "CARD-1", references: [] }] };
    const withReferences = { ...base, asset_cards: [{ id: "CARD-1", references: [
        { assetId, description: "Use the same wardrobe." },
        { asset_id: assetId, description: "Keep the original hairstyle." },
    ] }] };
    assert.deepEqual(changedModelTextIdDiagnostics(base, withReferences), []);
    withReferences.asset_cards[0].references[0].description = `Copy ${assetId} into the scene.`;
    assert.deepEqual(changedModelTextIdDiagnostics(base, withReferences).map(({ code, path, matchedText }) =>
        [code, path, matchedText]), [["INTERNAL_ID_IN_PROMPT", "director.source.asset_cards.0.references.0.description", assetId]]);
});

test("asset deletion requires explicit confirmation in the revision-checked operation contract", () => {
    const operation = productionOperationContract("delete_director_asset").operations[0];
    assert.deepEqual(operation.preconditions?.length, 1);
    assert.equal(productionEditSchema.safeParse({ operationId: "delete-asset", expectedRevision: 1, ops: [{ type: "delete_director_asset", id: "PROP1", confirmed: true }] }).success, true);
    assert.equal(productionEditSchema.safeParse({ operationId: "delete-asset", expectedRevision: 1, ops: [{ type: "delete_director_asset", id: "PROP1", confirmed: false }] }).success, false);
});

test("shot merge contract documents automatic camera and nested patch handling", () => {
    const preconditions = productionOperationContract("edit_director_shot").operations[0].preconditions?.join(" ") || "";
    assert.match(preconditions, /automatically combines complementary camera fields/);
    assert.match(preconditions, /unions\/deduplicates attention_subject_ids/);
    assert.match(preconditions, /when the same camera field conflicts, cameraShotId/);
    assert.match(preconditions, /nested patches: omitted fields are preserved/);
});

test("MCP edit schemas reject formerly opaque invalid operations", () => {
    for (const schema of [toolInputSchemas.production_edit]) {
        for (const op of [{ type: "set_director_brief", brief: {} }, { type: "patch_director_source", patch: {} }]) {
            assert.equal(schema.safeParse({ projectId: "canvas", episodeId: "episode", operationId: "op", expectedRevision: 0, ops: [op] }).success, false);
        }
    }
});

test("patch_director_source exposes only registered fields and validates fields against the selected entity", () => {
    const edit = (operation: Record<string, unknown>) => ({ operationId: "patch-contract", expectedRevision: 0, ops: [operation] });
    const allowed = { type: "patch_director_source", entity: "asset", id: "ASSET1", patch: { description: "A usable reference." } };
    const unknownField = { type: "patch_director_source", entity: "asset", id: "ASSET1", patch: { purpose: "Not an asset source field" } };
    const wrongEntityField = { type: "patch_director_source", entity: "asset", id: "ASSET1", patch: { prompt_description: "Environment-only field" } };
    assert.equal(productionEditSchema.safeParse(edit(allowed)).success, true);
    assert.equal(productionEditSchema.safeParse(edit(unknownField)).success, false);
    assert.equal(productionEditSchema.safeParse(edit(wrongEntityField)).success, false);
    assert.equal(toolInputSchemas.production_edit.safeParse({ ...edit(unknownField), kind: "episode", id: "EP1" }).success, false,
        "MCP input validation rejects an invalid patch before the Backend request");
    const patchContract = productionOperationContract("patch_director_source");
    assert.equal(JSON.stringify(patchContract.jsonSchema).includes('"purpose":'), false);
    assert.equal(JSON.stringify(patchContract.jsonSchema).includes("additionalProperties"), true);
});

test("旧制作台字段族 performance/combat 明确拒绝，snapshot 里的旧数据保持不动", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.shots = [{ id: "SHOT1", camera: { framing: "MS", movement: "pan", attention_subject_ids: ["SUB1"], lens: "50mm" },
        performance: { tracks: { shenyan: { start: 0, end: 24, cue: "停步", visibility: "visible" } } } }];
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SHOT1", { performance: { tracks: {} } }), /已下线/);
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SHOT1", { combat: {} }), /已下线/);
    // 新字段仍可写入，且未提交的嵌套 camera 字段保持原值
    applyDirectorSourcePatch(director, "shot", "SHOT1", { camera: { movement: "push-in" }, action: "他从雾里走出来。" });
    const shot = (director.source.shots as Array<Record<string, any>>)[0];
    assert.deepEqual(shot.camera, { framing: "MS", movement: "push-in", attention_subject_ids: ["SUB1"], lens: "50mm" });
    assert.equal(shot.action, "他从雾里走出来。");
    assert.deepEqual(shot.performance.tracks.shenyan, { start: 0, end: 24, cue: "停步", visibility: "visible" }, "旧数据不被清掉，只是不再由新流程写入");
});

test("ShotEditor 标注字段 action/imagePrompt/transition 可经 patch_director_source 写入 Shot 真值", () => {
    for (const field of ["action", "imagePrompt", "transition"] as const) {
        assert.equal((directorPatchFields.shot as readonly string[]).includes(field), true, `${field} 必须在 shot patch 白名单`);
    }
    const edit = (patch: Record<string, unknown>) => productionEditSchema.safeParse({
        operationId: "shot-editor-fields", expectedRevision: 0,
        ops: [{ type: "patch_director_source", entity: "shot", id: "SHOT1", patch }],
    });
    assert.equal(edit({ action: "甲推门进入", imagePrompt: "清晨门口的近景", transition: "fade" }).success, true);
    assert.equal(edit({ inventedShotField: "x" }).success, false, "未登记字段仍被拒绝");

    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.shots = [{ id: "SHOT1", duration_frames: 96, visual: "甲站在门口", camera: { framing: "MS" } }];
    const priorHash = director.sourceHash;
    applyDirectorSourcePatch(director, "shot", "SHOT1", { action: "甲推门进入", imagePrompt: "清晨门口的近景", transition: "fade" });
    const shot = (director.source.shots as Array<Record<string, any>>)[0];
    assert.equal(shot.action, "甲推门进入");
    assert.equal(shot.imagePrompt, "清晨门口的近景");
    assert.equal(shot.transition, "fade");
    assert.equal(shot.visual, "甲站在门口", "同批未提交的字段保留");
    assert.notEqual(director.sourceHash, priorHash, "标注字段进入 sourceHash");
    // 只改其中一个字段，其余保留（首帧反复编辑）
    applyDirectorSourcePatch(director, "shot", "SHOT1", { action: "甲转身离开" });
    assert.equal(shot.action, "甲转身离开");
    assert.equal(shot.imagePrompt, "清晨门口的近景");
    assert.equal(shot.transition, "fade");
    // 空串可清空字段
    applyDirectorSourcePatch(director, "shot", "SHOT1", { transition: "" });
    assert.equal(shot.transition, "");
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SHOT1", { inventedShotField: "x" }), /不允许直接修改字段/);
});

test("manual quote edit invalidates a derived source anchor without rewriting unrelated metadata", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    const anchor = { unit: "utf16", start: 0, end: 6, sourceDigest: "a".repeat(64) };
    const shot = { id: "SHOT1", sourceQuote: "甲走出房门。", sourceAnchor: anchor, camera: { framing: "MS" } };
    director.source.shots = [shot];
    applyDirectorSourcePatch(director, "shot", "SHOT1", { action: "甲走出房门。" });
    assert.deepEqual(shot.sourceAnchor, anchor);
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SHOT1", { sourceAnchor: anchor }), /不允许直接修改字段/);
    applyDirectorSourcePatch(director, "shot", "SHOT1", { sourceQuote: "甲已经走出房门。" });
    assert.equal(shot.sourceAnchor, undefined);
    assert.equal(shot.sourceQuote, "甲已经走出房门。");
});

test("asset canvas scope is a formal, validated source field that invalidates old compile receipts", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.asset_plan = [{ asset_id: "ROLE", canvas_scope: "episode" }];
    const priorHash = director.sourceHash;
    applyDirectorSourcePatch(director, "asset", "ROLE", { canvas_scope: "shared" });
    assert.equal((director.source.asset_plan as Array<Record<string, unknown>>)[0].canvas_scope, "shared");
    assert.notEqual(director.sourceHash, priorHash);
    assert.equal(director.artifacts.every(artifact => artifact.status === "stale"), true);
    assert.throws(() => applyDirectorSourcePatch(director, "asset", "ROLE", { canvas_scope: "other" }), /shared 或 episode/);
    (director.source.asset_plan as Array<Record<string, any>>)[0].sharedSource = { dramaId: "drama", assetId: "ROLE", sourceProjectId: "shared", sourceNodeId: "source-role" };
    assert.throws(() => applyDirectorSourcePatch(director, "asset", "ROLE", { canvas_scope: "episode" }), /必须保留 shared/);
});

test("script scene occurrences do not become reusable scene asset nodes without stable asset registration", () => {
    const entities = productionEntities({
        scene_registry: [
            { id: "SCRIPT_LOCATION", name: "草庐门前" },
            { id: "SC_LUWU", name: "草庐" },
            { id: "SHARED_SCENE", name: "共享场景" },
        ],
        script_scenes: [{ id: "script-1", scene_id: "SCRIPT_LOCATION" }],
        asset_plan: [
            { id: "asset-scene", entity_id: "SC_LUWU", kind: "scene" },
            { id: "shared-scene-asset", entity_id: "SHARED_SCENE", kind: "scene", sharedSource: { sourceNodeId: "shared" } },
        ],
        subject_registry: [],
    }, { kind: "episode", id: "EP_1" });
    assert.deepEqual(entities.filter(entity => entity.kind === "scene").map(entity => entity.entityId), ["SC_LUWU", "SHARED_SCENE"]);
});

test("Scene environment defaults serve visible and state-context usages while other context usages require explicit pictures", () => {
    const subject = { id: "SUB_SCENE", kind: "scene", entityRef: { kind: "scene", id: "SCENE" }, pictureBindings: [
        { id: "SCENE_ENV", provides: ["environment"], defaultFor: ["environment"], applicableState: {} },
    ] };
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, { subjectId: "SUB_SCENE", presentation: "visible", referencePurpose: ["environment"] }).bindingIds, ["SCENE_ENV"]);
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, { subjectId: "SUB_SCENE", presentation: "visible", referencePurpose: ["identity"] }).bindingIds, []);
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, { subjectId: "SUB_SCENE", presentation: "state_context", referencePurpose: ["environment"] }).bindingIds, ["SCENE_ENV"]);
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, { subjectId: "SUB_SCENE", presentation: "state_context", referencePurpose: ["environment"], pictureBindingIds: ["SCENE_ENV"] }).bindingIds, ["SCENE_ENV"]);
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, { subjectId: "SUB_SCENE", presentation: "state_context", referencePurpose: ["environment"], pictureBindingMode: "explicit" }).bindingIds, []);
    const character = { id: "SUB_CHAR", kind: "character", entityRef: { kind: "character", id: "CHAR" }, pictureBindings: [
        { id: "CHAR_IMG", provides: ["identity"], defaultFor: ["identity"], applicableState: {} },
    ] };
    assert.deepEqual(resolveSubjectPictureBindingIds(character, { subjectId: "SUB_CHAR", presentation: "state_context", referencePurpose: ["identity"] }).bindingIds, []);
    assert.deepEqual(resolveSubjectPictureBindingIds(character, { subjectId: "SUB_CHAR", presentation: "visible", referencePurpose: ["identity"] }).bindingIds, ["CHAR_IMG"]);
});

test("environment and asset-card patches update compiler source without changing script or asset plans", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.scene_registry = [{ id: "YARD", description: "Child at the coop window", prompt_description: "A child crouches" }, { id: "ROOM", description: "Room" }];
    director.source.asset_cards = [{ id: "YARD", prompt: "Child at the window", seven_steps: [{ step: 1, content: "Child at the window" }, { step: 2, content: "Keep materials" }] }];
    director.source.script_scenes = [{ id: "SC1", text: "The boy stands in the yard" }];
    director.source.asset_plan = [{ asset_id: "YARD", version: "v1" }];
    const beforeHash = director.sourceHash;
    const ops = [
        { type: "patch_director_source", entity: "environment", id: "YARD", patch: { description: "Empty courtyard", prompt_description: "A low coop window" } },
        { type: "patch_director_source", entity: "asset_card", id: "YARD", patch: { prompt: "Empty courtyard", seven_steps: [{ step: 1, content: "Empty courtyard" }, { step: 2, content: "Keep materials" }] } },
    ];
    assert.equal(productionEditSchema.safeParse({ operationId: "repair", expectedRevision: 1, ops }).success, true);
    applyDirectorSourcePatch(director, "environment", "YARD", ops[0].patch);
    applyDirectorSourcePatch(director, "asset_card", "YARD", ops[1].patch);
    assert.equal((director.source.scene_registry as any[])[0].prompt_description, "A low coop window");
    assert.equal((director.source.scene_registry as any[])[1].description, "Room");
    assert.equal((director.source.asset_cards as any[])[0].seven_steps[1].content, "Keep materials");
    assert.deepEqual(director.source.script_scenes, [{ id: "SC1", text: "The boy stands in the yard" }]);
    assert.deepEqual(director.source.asset_plan, [{ asset_id: "YARD", version: "v1" }]);
    assert.notEqual(director.sourceHash, beforeHash);
    assert.throws(() => applyDirectorSourcePatch(director, "environment", "missing", { description: "Missing" }, { allowCreate: false }), /已删除/);
    applyDirectorSourcePatch(director, "environment", "new-environment", { description: "New environment" });
    assert.ok((director.source.scene_registry as any[]).some(item => item.id === "new-environment"));
    applyDirectorSourcePatch(director, "asset_card", "YARD", { references: [] });
    assert.deepEqual((director.source.asset_cards as any[])[0].references, []);
});

test("video aspect kickoff distinguishes an explicit canvas-inherit choice from an unanswered setting", () => {
    const inherited = productionSettingsSchema.safeParse({ mode: "manual", imageModel: "", h3Model: "", videoAspectRatio: null, videoAspectRatioConfirmed: true });
    assert.equal(inherited.success, true);
    if (inherited.success) {
        assert.equal(inherited.data.videoAspectRatio, null);
        assert.equal(inherited.data.videoAspectRatioConfirmed, true);
    }
    const selected = productionEditSchema.safeParse({ operationId: "ratio", expectedRevision: 0, ops: [{ type: "set_settings", patch: { videoAspectRatio: "16:9", videoAspectRatioConfirmed: true } }] });
    assert.equal(selected.success, true);
    const unanswered = productionSettingsSchema.parse({ mode: "manual", imageModel: "", h3Model: "" });
    assert.equal(unanswered.videoAspectRatioConfirmed, undefined);
});

test("storyboard image mode is an explicit production and drama-plan setting", () => {
    const settings = productionSettingsSchema.safeParse({ mode: "manual", imageModel: "", h3Model: "", storyboardImageMode: "skip" });
    assert.equal(settings.success, true);
    assert.equal(productionSettingsSchema.safeParse({ mode: "manual", imageModel: "", h3Model: "", storyboardImageMode: "sometimes" }).success, false);
    assert.equal(dramaProductionPlanSchema.parse({ storyboardImageMode: "skip" }).storyboardImageMode, "skip");
    assert.equal(productionEditSchema.safeParse({ operationId: "storyboard-mode", expectedRevision: 0, ops: [{ type: "set_settings", patch: { storyboardImageMode: "generate" } }] }).success, true);
    // 制作阶段游标：合法阶段写入放行，未知阶段被拒，缺省表示未初始化（老项目不受影响）。
    assert.equal(productionEditSchema.safeParse({ operationId: "stage-set", expectedRevision: 0, ops: [{ type: "set_settings", patch: { productionStage: { current: "shots", done: ["script", "assets"], note: "复用已有场景图" } } }] }).success, true);
    assert.equal(productionEditSchema.safeParse({ operationId: "stage-bad", expectedRevision: 0, ops: [{ type: "set_settings", patch: { productionStage: { current: "editing", done: [] } } }] }).success, false);
    assert.equal(productionEditSchema.safeParse({ operationId: "stage-none", expectedRevision: 0, ops: [{ type: "set_settings", patch: { parallelScenes: true } }] }).success, true);
});

test("drama plan carries source split and media rhythm without breaking old plans", () => {
    // 老规划没有这两个字段：解析后拿到默认值（全部章节、一章一集、逐项确认）。
    const legacy = dramaProductionPlanSchema.parse({ sourceScript: "第一章 一" });
    assert.deepEqual(legacy.sourceSplit, { excluded: [], perEpisode: 1, maxChars: 0 });
    assert.equal(legacy.mediaProductionMode, "per_item");
    // 用户选择：预留章、每 N 章一集、只跑文本。
    const chosen = dramaProductionPlanSchema.parse({ sourceSplit: { excluded: [2, 5], perEpisode: 3, maxChars: 3000 }, mediaProductionMode: "prompt_only" });
    assert.deepEqual(chosen.sourceSplit.excluded, [2, 5]);
    assert.equal(chosen.sourceSplit.perEpisode, 3);
    assert.equal(chosen.mediaProductionMode, "prompt_only");
    // 边界：每集章数有上限 12，未知节奏被拒。
    assert.equal(dramaProductionPlanSchema.safeParse({ sourceSplit: { perEpisode: 13 } }).success, false);
    assert.equal(dramaProductionPlanSchema.safeParse({ sourceSplit: { excluded: [0] } }).success, false);
    assert.equal(dramaProductionPlanSchema.safeParse({ mediaProductionMode: "auto" }).success, false);
});

test("new word policy accepts 2901 and 6500 words without truncation, while the historical policy retains its ceiling", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.segments = [{ id: "segment", mode: "Ref2VA" }];
    for (const words of [2901, 6500, 2199]) {
        const prompt = `detailed_description:\n${"authored ".repeat(words)}\n\noverall_soundscape:\nWind.`;
        director.artifacts = [{ id: "prompt", targetId: "segment", kind: "h3", status: "ready", prompt, sha256: "0".repeat(64), sourceHash: "0".repeat(64), references: [], receipt: { sourceHash: "0".repeat(64), promptHash: "0".repeat(64), engineRuntimeId: director.engine.runtimeId, validator: "fixture" } }];
        assert.equal(ref2vaPromptDiagnostics(director, null).length, words < 2200 ? 1 : 0);
        assert.equal(ref2vaPromptDiagnostics(director, 2900).length, 1);
        assert.equal(director.artifacts[0].prompt, prompt);
    }
});

test("Ref2VA length validation follows matched compiler receipts, including a zero minimum", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.segments = [{ id: "segment", mode: "Ref2VA" }];
    const prompt = `detailed_description:\n${"authored ".repeat(100)}\n\noverall_soundscape:\nWind.`;
    const receipt = { sourceHash: director.sourceHash, promptHash: "0".repeat(64), engineRuntimeId: director.engine.runtimeId,
        validator: "compile_h3/validate_package", diagnostics: { accepted: true, formatPass: "PASSED", detailPolicy: { minimum_words: 0 } } };
    director.artifacts = [{ id: "prompt", targetId: "segment", kind: "h3", status: "ready", prompt,
        sha256: receipt.promptHash, sourceHash: receipt.sourceHash, references: [], receipt }];
    assert.deepEqual(ref2vaPromptDiagnostics(director, null), []);
    assert.equal(ref2vaPromptDiagnostics(director, 90).length, 1);
    receipt.diagnostics.detailPolicy.minimum_words = 200;
    assert.equal(ref2vaPromptDiagnostics(director, null).length, 1);
    receipt.diagnostics.detailPolicy.minimum_words = 0;
    receipt.engineRuntimeId = "unmatched-runtime";
    assert.equal(ref2vaPromptDiagnostics(director, null).length, 1);
    receipt.engineRuntimeId = director.engine.runtimeId;
    receipt.promptHash = "1".repeat(64);
    assert.equal(ref2vaPromptDiagnostics(director, null).length, 1);
    assert.equal(director.artifacts[0].prompt, prompt);
});

test("Ref2VA CRLF validation counts the same words while preserving prompt bytes", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.segments = [{ id: "segment", mode: "Ref2VA" }];
    for (const newline of ["\n", "\r\n", "\r"]) {
        const prompt = `detailed_description:${newline}${"authored ".repeat(2400)}${newline}${newline}overall_soundscape:${newline}Wind.`;
        director.artifacts = [{ id: "prompt", targetId: "segment", kind: "h3", status: "ready", prompt, sha256: "0".repeat(64), sourceHash: "0".repeat(64), references: [], receipt: { sourceHash: "0".repeat(64), promptHash: "0".repeat(64), engineRuntimeId: director.engine.runtimeId, validator: "fixture" } }];
        assert.deepEqual(ref2vaPromptDiagnostics(director, 2900), []);
        assert.equal(director.artifacts[0].prompt, prompt);
    }
});

test("a retained Ref2VA receipt uses its original compiler policy after scoped compilation changes the production engine", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    const engine = structuredClone(director.engine), prompt = "detailed_description:\nA quiet shot.\n\noverall_soundscape:\nWind.";
    director.source.segments = [{ id: "old-segment", mode: "Ref2VA" }];
    director.artifacts = [{ id: "old-prompt", targetId: "old-segment", kind: "h3", status: "ready", prompt, sha256: "0".repeat(64), sourceHash: director.sourceHash, references: [],
        receipt: { sourceHash: director.sourceHash, promptHash: "0".repeat(64), engineRuntimeId: engine.runtimeId, engine, validator: "compile_h3/validate_package",
            diagnostics: { accepted: true, formatPass: "PASSED", detailPolicy: { minimum_words: 0 } } } }];
    director.engine = { commit: "b".repeat(40), patchVersion: "next", runtimeId: "next", version: "next" };
    assert.deepEqual(ref2vaPromptDiagnostics(director, null), []);
    director.artifacts[0].receipt.engineRuntimeId = "forged-runtime";
    assert.equal(ref2vaPromptDiagnostics(director, null).length, 1);
});

test("manual compilation is retired from tools and requests", () => {
    assert.ok(!Object.hasOwn(toolInputSchemas, "production_compile"));
    assert.ok(!Object.hasOwn(toolInputSchemas, "production_apply_compilation"));
    assert.equal(toolInputSchemas.production_preflight.safeParse({ kind: "episode", id: "episode", action: "compile", request: { expectedRevision: 1 } }).success, false);
    const contract = productionOperationContract();
    assert.equal(Object.hasOwn(contract.requests, "compile"), false);
    assert.doesNotMatch(JSON.stringify(contract), /request_director_(clip|shot)_refresh/);
    assert.throws(() => productionOperationContract("request_director_clip_refresh"), /Unknown/);
});

test("diagnostic actions override severity and retain legacy error compatibility", () => {
    const qualityError: ProductionDiagnostic = { code: "QUALITY_ADVICE", path: "segment.prompt", targetId: "SEG1", message: "Improve wording", severity: "error", blockingActions: [] };
    assert.equal(diagnosticBlocksAction(qualityError, "generate"), false);

    const missingMedia: ProductionDiagnostic = { code: "REFERENCE_MISSING", path: "segment.references", targetId: "SEG1", message: "Selected image is unavailable", severity: "warning", blockingActions: ["generate"] };
    assert.equal(diagnosticBlocksAction(missingMedia, "generate"), true);

    const legacy: ProductionDiagnostic = { code: "LEGACY_SOURCE_INVALID", path: "director.source", message: "Invalid source", severity: "error" };
    assert.equal(diagnosticBlocksAction(legacy, "generate"), true);
});

test("production spec fields patch document-level settings with strict shapes", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    const ops = [
        { type: "patch_director_source", entity: "spec", patch: { fps_num: 25, fps_den: 1, generation_clip_limit: 10, delivery_scope: "prompt_only", prompt_detail_policy: { profile: "ref2va_v2" } } },
        { type: "patch_director_source", entity: "spec", patch: { production_total_duration: "90/1" } },
    ];
    assert.equal(productionEditSchema.safeParse({ operationId: "spec", expectedRevision: 1, ops }).success, true);
    const priorHash = director.sourceHash;
    applyDirectorSourcePatch(director, "spec", undefined, { fps_num: 25 });
    assert.equal(Number((director.source as Record<string, unknown>).fps_num), 25);
    assert.notEqual(director.sourceHash, priorHash);
    applyDirectorSourcePatch(director, "spec", undefined, { production_total_duration: "90/1" });
    assert.equal(String((director.source as Record<string, unknown>).production_total_duration), "90/1");
    applyDirectorSourcePatch(director, "spec", undefined, { production_total_duration: "" });
    assert.equal(Object.hasOwn(director.source, "production_total_duration"), false);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", undefined, { fps_num: 0 }), /整数/);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", undefined, { fps_num: "24" }), /整数/);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", undefined, { generation_clip_limit: 0 }), /整数/);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", undefined, { invented: true }), /规格字段/);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", "X", { fps_num: 24 }), /ID/);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", undefined, { production_total_duration: "soon" }), /秒数或/);
    assert.throws(() => applyDirectorSourcePatch(director, "spec", undefined, { prompt_detail_policy: { profile: " " } }), /profile/);
});

test("story structure patches synopsis, threads and five-stage arc without losing other keys", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.story = { extra_key: "keep" };
    applyDirectorSourcePatch(director, "story", undefined, { synopsis: "s", A: "a", B: "b", C: "c", five_stage_arc: ["一", "二", "三", "四", "五"] });
    const story = director.source.story as Record<string, any>;
    assert.deepEqual([story.synopsis, story.A, story.B, story.C], ["s", "a", "b", "c"]);
    assert.equal(story.extra_key, "keep");
    assert.equal(story.five_stage_arc.length, 5);
    assert.ok(productionEditSchema.safeParse({ operationId: "story", expectedRevision: 1, ops: [{ type: "patch_director_source", entity: "story", patch: { synopsis: "s" } }] }).success);
    assert.throws(() => applyDirectorSourcePatch(director, "story", undefined, { five_stage_arc: ["一", "二", "三", "四"] }), /五/);
    assert.throws(() => applyDirectorSourcePatch(director, "story", undefined, { A: 7 }), /文字/);
    assert.throws(() => applyDirectorSourcePatch(director, "story", "S1", { synopsis: "x" }), /ID/);
    assert.throws(() => applyDirectorSourcePatch(director, "story", undefined, { beats: [] }), /故事线字段/);
});

test("shot features, combat, performance, segment motion, summary, audio and animation evidence validate at the patch boundary", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    director.source.shots = [{ id: "SH1" }];
    director.source.segments = [{ id: "SEG1", shot_ids: ["SH1"], summary: "before" }];
    applyDirectorSourcePatch(director, "shot", "SH1", { features: { combat: true, colossal: false } });
    assert.deepEqual((director.source.shots as Array<Record<string, any>>)[0].features, { combat: true, colossal: false });
    const combat = { force_source: "foot plants", timing: { axis_lock: "north-south", spatial_direction: "left-to-right", speed_curve: "accelerate", camera_sync: "track impact", phases: [], direction_facts: {}, speed_profile: {}, slow_motion: { enabled: false } } };
    const legacyCombat = combat;
    void legacyCombat;
    const performance = { beat_id: "B1", dominant_track: "gaze", tracks: { gaze: { start: 0, end: 12, cue: "shifts gaze", visibility: "close-up" } }, acting_design: { objective: "decide" } };
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SH1", { performance }), /已下线/);
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SH1", { features: { combat: "yes" } }), /true 或 false/);
    applyDirectorSourcePatch(director, "shot", "SH1", { features: { combat: false } });
    assert.throws(() => applyDirectorSourcePatch(director, "shot", "SH1", { features: { combat: false }, combat: {} }), /已下线|关闭/);
    applyDirectorSourcePatch(director, "shot", "SH1", { features: { combat: true } });
    applyDirectorSourcePatch(director, "segment", "SEG1", { motion_profile: { medium: "live_action", cut_style: "硬切" } });
    assert.equal((director.source.segments as Array<Record<string, any>>)[0].motion_profile.cut_style, "硬切");
    assert.throws(() => applyDirectorSourcePatch(director, "segment", "SEG1", { motion_profile: { fps: 24 } }), /文字说明/);
    applyDirectorSourcePatch(director, "segment", "SEG1", { summary: "" });
    assert.equal(Object.hasOwn((director.source.segments as Array<Record<string, any>>)[0], "summary"), false);
    const binding = { id: "AUD1", label: "<Audio 1>", sourceNode: { projectId: "P", nodeId: "N" }, storageKey: "k", sha256: "a".repeat(64), role: "source_audio", shotIds: ["SH1"], mimeType: "audio/mpeg" };
    applyDirectorSourcePatch(director, "segment", "SEG1", { audio_bindings: [binding] });
    assert.equal((director.source.segments as Array<Record<string, any>>)[0].audio_bindings.length, 1);
    assert.throws(() => applyDirectorSourcePatch(director, "segment", "SEG1", { audio_bindings: [{ ...binding, mimeType: "video/mp4" }] }), /不合格/);
    assert.throws(() => applyDirectorSourcePatch(director, "segment", "SEG1", { audio_bindings: [{ ...binding, shotIds: [] }] }), /不合格/);
    const evidence = [{ term_id: "ANIM-01", term: "anticipation", time_window: "0-12f", observable_fact: "weight shifts before the strike", camera_or_layout: "full-body profile keeps both feet visible", sound_or_qa: "shoe scrape precedes contact" }];
    applyDirectorSourcePatch(director, "segment", "SEG1", { animation_term_ids: ["ANIM-01"], animation_term_evidence: evidence });
    assert.deepEqual((director.source.segments as Array<Record<string, any>>)[0].animation_term_evidence, evidence);
    assert.throws(() => applyDirectorSourcePatch(director, "segment", "SEG1", { animation_term_ids: [""] }), /非空字符串数组/);
    assert.throws(() => applyDirectorSourcePatch(director, "segment", "SEG1", { animation_term_evidence: [{ ...evidence[0], sound_or_qa: "" }] }), /sound_or_qa/);
});
test("camera.framing accepts only the seven static framings and steers transition labels to the visual/movement split", () => {
    const director = productionOperationContract("set_director_production").operations[0].example.director as DirectorProduction;
    (director.source.shots as any[]).push({ id: "S1" });
    for (const framing of [...SHOT_FRAME_VALUES]) applyDirectorSourcePatch(director, "shot", "S1", { camera: { framing } });
    assert.equal((director.source.shots as any[]).find(shot => shot.id === "S1")!.camera.framing, "ECU");
    // A patch touching other camera fields leaves an untouched framing alone.
    applyDirectorSourcePatch(director, "shot", "S1", { camera: { movement: "static hold" } });
    assert.equal((director.source.shots as any[]).find(shot => shot.id === "S1")!.camera.movement, "static hold");
    assert.equal(readShotFraming({ framing: undefined }), undefined);
    // Explicit non-vocabulary values — including empty strings that would silently
    // erase the compiled Framing line — are rejected with the three-field recipe.
    for (const framing of ["MS转CU", "中景转特写", "BSCU", ""]) {
        assert.throws(() => applyDirectorSourcePatch(director, "shot", "S1", { camera: { framing } }), /不在有效词表 EWS\/WS\/FS\/MS\/MCU\/CU\/ECU/);
        assert.throws(() => applyDirectorSourcePatch(director, "shot", "S1", { camera: { framing } }), /落点或主导景别[\s\S]*visual[\s\S]*movement/);
    }
});

test("production preflight only exposes supported online actions", () => {
    assert.equal(productionPreflightSchema.safeParse({ action: "compile", request: { expectedRevision: 1 } }).success, false);
    assert.equal(productionPreflightSchema.safeParse({ action: "generate", request: {} }).success, true);
});

test("角色造型（characterImages 的 selected_result）就是身份图：显式选造型不再被身份校验拦下", () => {
    const look = { id: "LOOK_MARRIAGE", assetId: "A1", sourceNode: { projectId: "CANVAS", nodeId: "CHAR_NODE" },
        selection: { mode: "selected_result", resultId: "CHAR_NODE:character-image:image:marriage" }, provides: ["clothing"], applicableState: {}, defaultFor: [] };
    const identity = { id: "IDENTITY", assetId: "A1", sourceNode: { projectId: "CANVAS", nodeId: "CHAR_NODE" },
        selection: { mode: "node_selection" }, provides: ["identity"], applicableState: {}, defaultFor: ["identity"] };
    const subject = { id: "SUB_CHAR", kind: "character", entityRef: { kind: "character", id: "CHAR" }, pictureBindings: [identity, look] };
    const explicitLook = { subjectId: "SUB_CHAR", presentation: "visible", referencePurpose: ["identity"], pictureBindingMode: "explicit", pictureBindingIds: ["LOOK_MARRIAGE"] };
    const resolved = resolveSubjectPictureBindingIds(subject, explicitLook);
    assert.deepEqual(resolved.bindingIds, ["LOOK_MARRIAGE"]);
    assert.deepEqual(resolved.issues, []);
    assert.equal(resolved.identityBlocker, undefined);
    assert.equal(resolved.identitySuggestion, undefined, "造型已是身份图，不需要再补一张身份图");
    // 默认（未显式选图）仍取声明了 identity 的默认绑定，不会因为造型也算身份图而歧义。
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, { subjectId: "SUB_CHAR", presentation: "visible", referencePurpose: ["identity"] }).bindingIds, ["IDENTITY"]);
    // 只是借来的纯服装图（没有造型的 character-image selected_result）仍不算身份图，校验照旧拦下并可建议补身份图。
    const borrowed = { id: "BORROW_COAT", assetId: "A2", sourceNode: { projectId: "CANVAS", nodeId: "LENDER" }, provides: ["clothing"], applicableState: {}, defaultFor: [] };
    const blocked = resolveSubjectPictureBindingIds({ ...subject, pictureBindings: [identity, borrowed] },
        { ...explicitLook, pictureBindingIds: ["BORROW_COAT"] });
    assert.ok(blocked.identityBlocker?.includes("已选图片绑定"), JSON.stringify(blocked));
    assert.equal(blocked.identitySuggestion, "IDENTITY");
});

test("manual Shot cast patch retracts only unresolved Hermes character labels",()=>{
    const director={source:{shots:[]},sourceHash:"0".repeat(64),executionAuthorized:false,artifacts:[],workflow:{}} as unknown as DirectorProduction;
    const shot:Record<string,any>={id:"SHOT1",hermesReferenceTraceMode:"unresolved",hermesCharacterNames:["未登记"],hermesPropNames:["书"]};
    director.source.shots=[shot];
    applyDirectorSourcePatch(director,"shot","SHOT1",{action:"走入房间"});
    assert.deepEqual(shot.hermesCharacterNames,["未登记"]);
    applyDirectorSourcePatch(director,"shot","SHOT1",{characters:[]});
    assert.equal(shot.hermesCharacterNames,undefined);
    assert.deepEqual(shot.hermesPropNames,["书"]);
});

test("purpose selection diagnoses missing selected attributes and pinned expressions do not impersonate identity", () => {
    const subject = { id: "P", kind: "character", pictureBindings: [
        { id: "face", provides: ["identity"], defaultFor: ["identity"] },
        { id: "body", provides: ["body"], defaultFor: ["body"] },
        { id: "expression", provides: ["expression"], defaultFor: ["expression"], selection: { mode: "selected_result", resultId: "node:character-image:image:smile" } },
        { id: "wardrobe", provides: ["wardrobe"], defaultFor: ["wardrobe"] },
    ] };
    const usage = { presentation: "visible", referencePurpose: ["identity", "expression", "body", "clothing"] };
    assert.deepEqual(resolveSubjectPictureBindingIds(subject, usage), { bindingIds: ["face", "expression", "body", "wardrobe"], issues: [] });
    const partial = resolveSubjectPictureBindingIds(subject, { ...usage, pictureBindingIds: ["expression", "body"] });
    assert.deepEqual(partial.bindingIds, ["expression", "body"]);
    assert.ok(partial.identityBlocker);
    assert.ok(partial.issues.some(issue => issue.includes("clothing")));
    assert.equal(resolveSubjectPictureBindingIds(subject, { ...usage, pictureBindingMode: "explicit", pictureBindingIds: [] }).issues.length, 0);
});
