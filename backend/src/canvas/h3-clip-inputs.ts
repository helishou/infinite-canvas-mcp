import { existsSync } from "node:fs";
import { h3PreviousClip, h3TailSourceTask } from "./h3-boundary-source.js";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import type { CanvasProject } from "../db.js";
import type { Stores } from "../stores/types.js";
import { h3ClipCacheFingerprint, h3ClipCacheFingerprintV1, h3ConfirmationFingerprintParams, h3ConfirmationKind, pickH3PostpassParams, stableH3Fingerprint } from "./h3-cache.js";
import { h3AudioModel, h3AudioSelectionHash, selectH3References } from "./h3-video-request.js";
import { compileH3Submission, h3ScenePrompt } from "./h3-clip-compilation.js";
import {
    extractParams, h3Defaults, H3_OUTGOING_CONTEXT_KEYS, mediaStorageKey, normalizeTaskMode, recordOf, withPlannedSeed,
    type H3Plan, type H3RunInput, type H3Segment,
} from "./h3-run-input.js";

/** A frozen run reads the supplied draft during planning, then its persisted runPlan at execution. */
export type H3DraftSnapshot = { project: CanvasProject; defaults: Record<string, unknown>; deferredPredecessor?: { nodeId: string; segmentId: string } };

// These are observer bookkeeping, not generation inputs; the child wire request
// already projects only authored H3/workflow parameters.
const CANVAS_CONTROL_PARAMS = new Set(["canvasCallerHash", "canvasProductionTarget", "canvasInputHash", "canvasInputDefaults", "canvasFrozenInput"]);
const ARCHIVED_OFF_FIELDS = ["motionContextEnabled", "tailFrameContinuation", "videoContinuation"] as const;
const explicitOrImplicitOff = (value: unknown) => value === undefined || value === false;

export class H3ClipInputs {
    constructor(
        private readonly stores: Pick<Stores, "projects" | "settings" | "logs"> & Partial<Pick<Stores, "media" | "tasks">>,
        private readonly snapshot?: H3DraftSnapshot,
    ) {}

    getProject(projectId: string) {
        return this.snapshot?.project.id === projectId ? this.snapshot.project : this.stores.projects.get(projectId);
    }

    defaults(fromPlan?: Record<string, unknown>) {
        return h3Defaults(this.stores.settings, fromPlan || this.snapshot?.defaults);
    }

    projectFor(input: H3RunInput) {
        return input.runPlan?.version === 1 ? input.runPlan.project : this.getProject(input.projectId)!;
    }

    read(input: H3RunInput, plan: H3Plan) {
        const project = this.projectFor(input);
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId)!;
        const metadata = recordOf(node.metadata);
        const segments = metadata.segments as H3Segment[];
        const segment = segments.find((item) => String(item.id || "") === plan.segmentId)!;
        const defaults = this.defaults(input.runPlan?.defaults);
        const sceneDigest = (key: string) => {
            const frozen = input.runPlan?.referenceDigests?.[key];
            if (plan.sceneDigestKeys) return plan.sceneDigestKeys.includes(key) ? frozen : undefined;
            // Old plans did not distinguish indexed digests from integrity-only hashes.
            const indexed = this.stores.media?.meta(key)?.sha256;
            return !frozen || frozen === indexed ? indexed || undefined : undefined;
        };
        // Before sheet + scene composition, queued sheet-enabled Clips never
        // consulted scene digests. Keep their frozen Picture numbering on resume.
        const legacyCompositeSlots = !!input.runPlan && segment.storyboardCompositeEnabled === true && !plan.sceneDigestKeys;
        const legacySceneIdentity = !!input.runPlan && plan.sceneIdentityVersion !== 2;
        const legacyAuxiliaryReferences = !!input.runPlan && plan.auxiliaryReferenceVersion !== 1;
        return { project, metadata, segments, segment, defaults, sceneDigest, legacyCompositeSlots, legacySceneIdentity, legacyAuxiliaryReferences };
    }

    /** A persisted fingerprint applies only to the still-selected, complete archived output. */
    selectedOutputMatches(segment: H3Segment, fingerprint: string, requireArchive: boolean) {
        if (!fingerprint || segment.cacheFingerprint !== fingerprint || segment.inputOutdated === true || segment.firstPassReady === true) return false;
        if (!requireArchive) return Boolean(segment.result || segment.resultStorageKey);
        return this.hasSelectedArchive(segment);
    }

    hasSelectedArchive(segment: H3Segment) {
        const media = segment.resultStorageKey ? this.stores.media?.meta(segment.resultStorageKey) : undefined;
        return Boolean(media?.filePath && existsSync(media.filePath));
    }

    canWaitForTail(projectId: string, nodeId: string, previous: H3Segment) {
        const parentId = h3TailSourceTask(previous);
        const task = parentId ? this.stores.tasks?.get(parentId) : undefined;
        if (task?.kind !== "canvas-h3-run" || task.input.projectId !== projectId || !["queued", "running"].includes(task.status)) return false;
        const plans = (task.input as H3RunInput).runPlan?.plans ?? task.result?.plans;
        return Array.isArray(plans) && plans.some(row => row?.nodeId === nodeId && row.segmentId === previous.id);
    }

    cacheState(
        input: H3RunInput,
        plan: H3Plan,
        override: Record<string, unknown>,
        fingerprints: Map<string, string>,
        completedByKey: Map<string, Record<string, unknown>> = new Map(),
    ) {
        override = withPlannedSeed(input, plan, override);
        const projectId = input.projectId;
        const { project, metadata, segments, segment, defaults, sceneDigest, legacyCompositeSlots, legacySceneIdentity } = this.read(input, plan);
        const params = extractParams(segment, override, metadata, defaults);
        // A Clip's authored taskMode is its execution contract. Node-level mode
        // is only a default and can differ when one H3 node contains mixed modes.
        const taskMode = normalizeTaskMode(segment.taskMode || segment.mode || params.taskMode || params.mode);
        const { compilation } = compileH3Submission(project, segment, taskMode, sceneDigest, legacyCompositeSlots, legacySceneIdentity);
        const scenePrompt = h3ScenePrompt(project, segment, compilation);
        const aiConfig = this.stores.settings.get("ai.config");
        const model = h3AudioModel(params, aiConfig);
        const hasAudio = compilation.references.some(ref => ref.mediaType === "audio") || params.audioDrive === true;
        const currentAudioHash = hasAudio ? h3AudioSelectionHash(model,
            selectH3References(segment, compilation.references.map(ref => ({ ...ref, type: ref.mediaType, name: ref.label })),
                taskMode, model, aiConfig).audioRefs, params) : undefined;
        // In-flight settlement and confirmation use the accepted identity, not
        // a capability that may change after the engine already received its job.
        const legacyAudioCache = !!input.runPlan && plan.audioCacheVersion !== 1;
        const frozenAudioHash = hasAudio && input.runPlan ? plan.audioSelectionHash : undefined;
        const acceptedAudioHash = legacyAudioCache ? undefined : frozenAudioHash ?? currentAudioHash;
        const audioChangedAfterAcceptance = !!frozenAudioHash && currentAudioHash !== frozenAudioHash;
        const { previous, nodeId: sourceNodeId, formal } = h3PreviousClip(project, plan.nodeId, plan.segmentId, segments[plan.segmentIndex - 1]);
        let previousFingerprint = previous ? fingerprints.get(`${sourceNodeId}:${String(previous.id || "")}`) || String(previous.cacheFingerprint || "") : "";
        let unresolvedSource = false;
        if (previous?.tailFrameContinuation === true || previous?.videoContinuation === true) {
            // The previous clip's prompt/settings fingerprint can stay the same
            // when a fresh random generation replaces its video. Continuation
            // consumers depend on that concrete media, so include its identity
            // in the cache key (prefer this run's completed output over the
            // frozen canvas snapshot).
            const completed = completedByKey.get(`${sourceNodeId}:${String(previous.id || "")}`);
            const selectedSource = input.runPlan?.plans.some(candidate => candidate.nodeId === sourceNodeId && candidate.segmentId === previous.id);
            const activeSource = h3TailSourceTask(previous);
            const completedOutput = completed?.specification ? {} : recordOf(completed?.output);
            // Do not reuse a dependent using a previous take while the selected
            // predecessor is still unresolved or produced a specification mismatch.
            unresolvedSource = Boolean((selectedSource || activeSource) && !completedOutput.url);
            const previousMediaIdentity = unresolvedSource ? "unresolved-source-take" : String(completedOutput.storageKey || completedOutput.url || previous.resultStorageKey || previous.result || "");
            previousFingerprint = stableH3Fingerprint({ fingerprint: previousFingerprint,
                ...(formal ? { from: [sourceNodeId, previous.id] } : {}),
                ...(previous.tailFrameContinuation === true ? { tailFrameMedia: previousMediaIdentity } : { continuationVideo: previousMediaIdentity }) });
        }
        const confirming = override.confirmSecondPass === true;
        const firstPassReferences = confirming
            ? firstPassReferencesFromLog(this.stores.logs.list({ projectId, nodeId: plan.nodeId, segmentId: plan.segmentId, limit: 500 }), segment)
            : null;
        const useFirstPassReferences = firstPassReferences
            && stableH3Fingerprint(stableReferenceInputs(firstPassReferences)) === stableH3Fingerprint(stableReferenceInputs(compilation.references));
        const segmentFingerprintInput = { ...segment, previousTailFrameContinuation: previous?.tailFrameContinuation === true, previousVideoContinuation: previous?.videoContinuation === true };
        const requestParams = h3ConfirmationFingerprintParams(segment, params);
        const contentParams = Object.fromEntries(Object.entries(requestParams).filter(([key]) => !CANVAS_CONTROL_PARAMS.has(key)));
        const fingerprintInput = { segment: segmentFingerprintInput, params: contentParams, compiledPrompt: scenePrompt, previousFingerprint };
        const digest = (params: Record<string, unknown>, segment: Record<string, unknown> = segmentFingerprintInput, omitAudioSelection = false) => h3ClipCacheFingerprint({ ...fingerprintInput, params, segment,
            audioSelectionHash: omitAudioSelection ? undefined : acceptedAudioHash, styleTemplates: defaults.styleTemplates, references: referenceFingerprintInputs(compilation.references) });
        const fingerprint = digest(contentParams);
        // A confirmation replay still owns the exact first pass created with
        // the historical frozen request, even before its output becomes active.
        const historicalFirstPassFingerprint = confirming && Object.keys(requestParams).length !== Object.keys(contentParams).length
            ? digest(requestParams) : undefined;
        // v1 first-pass caches were fingerprinted from the raw params and complete
        // CompiledReference objects. Keep both exact historical inputs and the
        // log-backed reference snapshot so settings/timestamp normalization updates
        // do not invalidate an otherwise unchanged first pass.
        const legacyFingerprint = confirming ? h3ClipCacheFingerprintV1({ segment: segmentFingerprintInput, params, references: compilation.references, compiledPrompt: scenePrompt, previousFingerprint }) : undefined;
        const loggedLegacyFingerprint = confirming && useFirstPassReferences ? h3ClipCacheFingerprintV1({ segment: segmentFingerprintInput, params, references: firstPassReferences, compiledPrompt: scenePrompt, previousFingerprint }) : undefined;
        // First-pass confirmation deliberately ignores second-pass-only settings.
        // A completed output must still match them, including a one-run postpass override.
        const confirmation = h3ConfirmationKind(segment, params);
        const completedDigest = (firstPass: string) => confirmation ? stableH3Fingerprint({ firstPass, confirmation,
            postpass: pickH3PostpassParams(params, confirmation === "latent") }) : firstPass;
        const outputFingerprint = completedDigest(fingerprint);
        let matchingOutputFingerprint = outputFingerprint;
        let unprovenArchiveMismatch = false;
        if (!confirming && segment.cacheFingerprint && segment.cacheFingerprint !== outputFingerprint) {
            const historical = this.selectedHistoricalBasis(projectId, plan, segment);
            if (historical) {
                // Formal writeback may materialize false on a previously absent
                // switch. Recreate only that old off representation, and only
                // when both frozen/current effective states are also off.
                const oldOffRepresentation: Record<string, unknown> = { ...segmentFingerprintInput };
                for (const key of ARCHIVED_OFF_FIELDS) {
                    if (!explicitOrImplicitOff(segment[key]) || !explicitOrImplicitOff(historical.segment[key])
                        || !explicitOrImplicitOff(params[key]) || !explicitOrImplicitOff(historical.effectiveParams[key])) continue;
                    if (historical.segment[key] === undefined) delete oldOffRepresentation[key];
                    else oldOffRepresentation[key] = false;
                }
                const past = [
                    completedDigest(digest(contentParams, oldOffRepresentation)),
                    completedDigest(digest({ ...contentParams, ...historical.controls }, oldOffRepresentation)),
                ];
                // Older hashes omitted audio selection. Only the exact producing
                // task's accepted audio hash can bridge that old fingerprint.
                if (currentAudioHash && historical.audioSelectionHash === currentAudioHash) {
                    past.push(completedDigest(digest(contentParams, oldOffRepresentation, true)),
                        completedDigest(digest({ ...contentParams, ...historical.controls }, oldOffRepresentation, true)));
                }
                if (past.includes(String(segment.cacheFingerprint))) matchingOutputFingerprint = String(segment.cacheFingerprint);
                else if (currentAudioHash && !historical.audioSelectionHash) {
                    // A pre-audio-evidence receipt can match the former raw-list
                    // fingerprint yet cannot prove which voice samples were sent.
                    const oldDigests = [
                        completedDigest(digest(contentParams, oldOffRepresentation, true)),
                        completedDigest(digest({ ...contentParams, ...historical.controls }, oldOffRepresentation, true)),
                    ];
                    if (oldDigests.includes(String(segment.cacheFingerprint))) unprovenArchiveMismatch = true;
                }
            } else {
                // An opaque old hash without its exact producing receipt might
                // include observer fields. Do not infer a paid semantic mismatch.
                unprovenArchiveMismatch = true;
            }
        }
        const output = !confirming && !unresolvedSource && !audioChangedAfterAcceptance && segment.result && this.selectedOutputMatches(segment, matchingOutputFingerprint, Boolean(input.requireMatchingOutput || (input.skipCompleted && Object.keys(input.params || {}).length))) ? {
            url: String(segment.result),
            ...(segment.resultStorageKey ? { storageKey: String(segment.resultStorageKey) } : {}),
            mimeType: "video/mp4",
            cacheFingerprint: matchingOutputFingerprint,
        } : null;
        return { fingerprint, outputFingerprint, matchingOutputFingerprint, unprovenArchiveMismatch, historicalFirstPassFingerprint, legacyFingerprint, loggedLegacyFingerprint, output, segment, params };
    }

    /** Only the exact selected historical take can supply observer bookkeeping.
     * Its prompt, settings, references and media are never substituted into today's comparison. */
    private selectedHistoricalBasis(projectId: string, plan: H3Plan, segment: H3Segment) {
        if (!this.stores.tasks || !segment.resultStorageKey || segment.inputOutdated || segment.firstPassReady) return;
        const take = selectedH3Take(segment);
        const child = typeof take?.taskId === "string" ? this.stores.tasks.get(take.taskId) : undefined;
        const binding = recordOf(recordOf(child?.input.params).canvasBinding);
        if (child?.kind !== "canvas-video" || child.status !== "succeeded" || !child.parentTaskId
            || binding.projectId !== projectId || binding.nodeId !== plan.nodeId || binding.segmentId !== plan.segmentId
            || !Array.isArray(child.result?.media) || !child.result.media.some(media => recordOf(media).storageKey === segment.resultStorageKey)) return;
        const parent = this.stores.tasks.get(child.parentTaskId);
        const historicalInput = parent?.input as H3RunInput | undefined;
        const exactPlan = historicalInput?.runPlan?.plans.find(item => item.nodeId === plan.nodeId && item.segmentId === plan.segmentId);
        if (parent?.kind !== "canvas-h3-run" || historicalInput?.projectId !== projectId || !exactPlan
            || !this.stores.tasks.events(parent.id).some(event => event.type === "clip_completed" && event.payload.childTaskId === child.id
                && event.payload.nodeId === plan.nodeId && event.payload.segmentId === plan.segmentId
                && recordOf(event.payload.output).storageKey === segment.resultStorageKey
                && event.payload.fingerprint === segment.cacheFingerprint)) return;
        try {
            const frozen = this.read(historicalInput, exactPlan);
            const params = historicalInput.params || {};
            const controls = Object.fromEntries(Object.entries(params).filter(([key]) => CANVAS_CONTROL_PARAMS.has(key)));
            const effectiveParams = extractParams(frozen.segment, params, frozen.metadata, frozen.defaults);
            return { controls, segment: frozen.segment, effectiveParams, audioSelectionHash: exactPlan.audioSelectionHash };
        } catch { return; }
    }

    /** The switch and its context controls live on the source clip; the next clip consumes them. */
    continuationOverride(input: H3RunInput, plan: H3Plan, override: Record<string, unknown>): Record<string, unknown> {
        if (!plan.continuation || plan.continuation.index === 1) return override;
        const resumeSeed = input.runPlan?.resumeSeed;
        if (resumeSeed && plan.nodeId === resumeSeed.nodeId && plan.continuation.group === resumeSeed.group
            && plan.continuation.index === resumeSeed.previousIndex + 1) return { ...override, ...resumeSeed.contextParams };
        const project = this.projectFor(input);
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const metadata = recordOf(node?.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const source = segments[plan.segmentIndex - 1];
        if (!source) throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 缺少上一段的潜空间续写开关`);
        const defaults = this.defaults(input.runPlan?.defaults);
        const sourceParams = extractParams(source, override, metadata, defaults);
        if (sourceParams.motionContextEnabled !== true) throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 缺少上一段的潜空间续写开关`);
        return { ...override, ...Object.fromEntries(H3_OUTGOING_CONTEXT_KEYS.filter((key) => sourceParams[key] !== undefined).map((key) => [key, sourceParams[key]])) };
    }

}

function stableReferenceInputs(references: unknown[]) {
    return references.map((value) => Object.fromEntries(Object.entries(recordOf(value)).filter(([key]) => !["createdAt", "updatedAt", "analysis", "type", "name", "resolved"].includes(key))));
}

function referenceFingerprintInputs(references: unknown[]) {
    return references.map((value) => Object.fromEntries(Object.entries(recordOf(value)).filter(([key]) => !["createdAt", "updatedAt", "analysis"].includes(key))));
}

function firstPassReferencesFromLog(logs: ReturnType<Stores["logs"]["list"]>, segment: H3Segment) {
    const storageKey = String(segment.firstPassStorageKey || mediaStorageKey(String(segment.firstPassResult || "")));
    if (!storageKey) return null;
    const log = logs.find((item) => item.outputs.some((output) => String(output.storageKey || "") === storageKey));
    if (!log) return null;
    const submission = recordOf(recordOf(log.params).submission);
    const bindingMap = Array.isArray(submission.bindingMap) ? submission.bindingMap as Array<Record<string, unknown>> : [];
    const actualReferences = Array.isArray(submission.actualReferences) ? submission.actualReferences as Array<Record<string, unknown>> : [];
    if (!bindingMap.length || !actualReferences.length) return null;
    const byId = new Map(actualReferences.map((reference) => [String(reference.id || ""), reference]));
    const references = bindingMap.map((binding) => {
        const reference = byId.get(String(binding.id || ""));
        if (!reference) return null;
        const compiledReference = { ...reference };
        for (const key of ["type", "name", "resolved", "runtime", "sourceSegmentId"]) delete compiledReference[key];
        return compiledReference;
    });
    return references.every(Boolean) ? references as Array<Record<string, unknown>> : null;
}
