import { existsSync } from "node:fs";
import type { CanvasProject } from "../db.js";
import type { Stores } from "../stores/types.js";
import { h3ClipCacheFingerprint, h3ClipCacheFingerprintV1, h3ConfirmationFingerprintParams, h3ConfirmationKind, pickH3PostpassParams, stableH3Fingerprint } from "./h3-cache.js";
import { compileH3Submission, h3ScenePrompt } from "./h3-clip-compilation.js";
import {
    extractParams, h3Defaults, H3_OUTGOING_CONTEXT_KEYS, mediaStorageKey, normalizeTaskMode, recordOf, withPlannedSeed,
    type H3Plan, type H3RunInput, type H3Segment,
} from "./h3-run-input.js";

/** A frozen run reads the supplied draft during planning, then its persisted runPlan at execution. */
export type H3DraftSnapshot = { project: CanvasProject; defaults: Record<string, unknown> };

export class H3ClipInputs {
    constructor(
        private readonly stores: Pick<Stores, "projects" | "settings" | "logs"> & Partial<Pick<Stores, "media">>,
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
        return { project, metadata, segments, segment, defaults, sceneDigest, legacyCompositeSlots };
    }

    /** A persisted fingerprint applies only to the still-selected, complete archived output. */
    selectedOutputMatches(segment: H3Segment, fingerprint: string, requireArchive: boolean) {
        if (!fingerprint || segment.cacheFingerprint !== fingerprint || segment.inputOutdated === true || segment.firstPassReady === true) return false;
        if (!requireArchive) return Boolean(segment.result || segment.resultStorageKey);
        const media = segment.resultStorageKey ? this.stores.media?.meta(segment.resultStorageKey) : undefined;
        return Boolean(media?.filePath && existsSync(media.filePath));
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
        const { project, metadata, segments, segment, defaults, sceneDigest, legacyCompositeSlots } = this.read(input, plan);
        const params = extractParams(segment, override, metadata, defaults);
        // A Clip's authored taskMode is its execution contract. Node-level mode
        // is only a default and can differ when one H3 node contains mixed modes.
        const taskMode = normalizeTaskMode(segment.taskMode || segment.mode || params.taskMode || params.mode);
        const { compilation } = compileH3Submission(project, segment, taskMode, sceneDigest, legacyCompositeSlots);
        const scenePrompt = h3ScenePrompt(project, segment, compilation);
        const previous = plan.segmentIndex > 0 ? segments[plan.segmentIndex - 1] : undefined;
        let previousFingerprint = previous ? fingerprints.get(`${plan.nodeId}:${String(previous.id || "")}`) || String(previous.cacheFingerprint || "") : "";
        if (previous?.tailFrameContinuation === true || previous?.videoContinuation === true) {
            // The previous clip's prompt/settings fingerprint can stay the same
            // when a fresh random generation replaces its video. Continuation
            // consumers depend on that concrete media, so include its identity
            // in the cache key (prefer this run's completed output over the
            // frozen canvas snapshot).
            const completedOutput = recordOf(completedByKey.get(`${plan.nodeId}:${String(previous.id || "")}`)?.output);
            const previousMediaIdentity = String(completedOutput.storageKey || completedOutput.url || previous.resultStorageKey || previous.result || "");
            previousFingerprint = stableH3Fingerprint({ fingerprint: previousFingerprint,
                ...(previous.tailFrameContinuation === true ? { tailFrameMedia: previousMediaIdentity } : { continuationVideo: previousMediaIdentity }) });
        }
        const confirming = override.confirmSecondPass === true;
        const firstPassReferences = confirming
            ? firstPassReferencesFromLog(this.stores.logs.list({ projectId, nodeId: plan.nodeId, segmentId: plan.segmentId, limit: 500 }), segment)
            : null;
        const useFirstPassReferences = firstPassReferences
            && stableH3Fingerprint(stableReferenceInputs(firstPassReferences)) === stableH3Fingerprint(stableReferenceInputs(compilation.references));
        const segmentFingerprintInput = { ...segment, previousTailFrameContinuation: previous?.tailFrameContinuation === true, previousVideoContinuation: previous?.videoContinuation === true };
        const fingerprintInput = { segment: segmentFingerprintInput, params: h3ConfirmationFingerprintParams(segment, params), compiledPrompt: scenePrompt, previousFingerprint };
        const fingerprint = h3ClipCacheFingerprint({ ...fingerprintInput, styleTemplates: defaults.styleTemplates, references: referenceFingerprintInputs(compilation.references) });
        // v1 first-pass caches were fingerprinted from the raw params and complete
        // CompiledReference objects. Keep both exact historical inputs and the
        // log-backed reference snapshot so settings/timestamp normalization updates
        // do not invalidate an otherwise unchanged first pass.
        const legacyFingerprint = confirming ? h3ClipCacheFingerprintV1({ segment: segmentFingerprintInput, params, references: compilation.references, compiledPrompt: scenePrompt, previousFingerprint }) : undefined;
        const loggedLegacyFingerprint = confirming && useFirstPassReferences ? h3ClipCacheFingerprintV1({ segment: segmentFingerprintInput, params, references: firstPassReferences, compiledPrompt: scenePrompt, previousFingerprint }) : undefined;
        // First-pass confirmation deliberately ignores second-pass-only settings.
        // A completed output must still match them, including a one-run postpass override.
        const confirmation = h3ConfirmationKind(segment, params);
        const outputFingerprint = confirmation ? stableH3Fingerprint({ firstPass: fingerprint, confirmation,
            postpass: pickH3PostpassParams(params, confirmation === "latent") }) : fingerprint;
        const output = !confirming && segment.result && this.selectedOutputMatches(segment, outputFingerprint, Boolean(input.requireMatchingOutput || (input.skipCompleted && Object.keys(input.params || {}).length))) ? {
            url: String(segment.result),
            ...(segment.resultStorageKey ? { storageKey: String(segment.resultStorageKey) } : {}),
            mimeType: "video/mp4",
            cacheFingerprint: outputFingerprint,
        } : null;
        return { fingerprint, outputFingerprint, legacyFingerprint, loggedLegacyFingerprint, output, segment, params };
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
