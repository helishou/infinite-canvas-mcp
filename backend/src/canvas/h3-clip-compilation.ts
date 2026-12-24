import { compileReferenceSubmission, REFERENCE_PROMPT_IDENTITY_ISSUE } from "@basketikun/canvas-agent/reference-contract";
import { remapCompositePrompt, storyboardCompositeDirective, storyboardCompositePlan } from "./storyboard-composite.js";
import { recordOf, type H3Ref, type H3Segment } from "./h3-run-input.js";

export function compileH3Submission(project: Record<string, unknown>, segment: H3Segment, taskMode: string,
    sceneDigest?: (key: string) => string | undefined, legacyCompositeSlots = false) {
    const cleaned = withoutLegacyQuickStoryboard(segment);
    // Validate the saved authoring-space witness once, before a legacy collage is
    // removed or a sheet/scene projection renumbers Pictures. Never apply those old
    // ordinals to derived slots, even after their original identities are restored.
    const projection = recordOf(segment.productionClipProjection);
    const pending = projection.referencePromptBaseline || segment.referencePromptBaseline;
    const savedIssues = pending ? compileReferenceSubmission(project, segment).issues.filter(issue => issue.code === REFERENCE_PROMPT_IDENTITY_ISSUE) : [];
    if (pending) {
        delete cleaned.referencePromptBaseline;
        if (projection.referencePromptBaseline) {
            const { referencePromptBaseline: _old, ...rest } = projection;
            cleaned.productionClipProjection = rest;
        }
    }
    const source = { ...cleaned, taskMode };
    // Remap the sheet from the full authored Picture space first. Only the final
    // compilation may collapse ordinary scenes, otherwise later numbers shift twice.
    const sceneOptions = { collapseSceneSlots: !legacyCompositeSlots, sceneDigest };
    const couldCompose = source.storyboardCompositeEnabled === true && String(taskMode || cleaned.mode || "ref2va").toLowerCase() === "ref2va";
    const authored = compileReferenceSubmission(project, source, couldCompose ? {} : sceneOptions);
    const composite = couldCompose ? storyboardCompositePlan(source, authored.authoredReferencePrompt === undefined ? undefined
        : { prompt: authored.authoredReferencePrompt, references: authored.references }) : null;
    const original = couldCompose && !composite && sceneOptions.collapseSceneSlots ? compileReferenceSubmission(project, source, sceneOptions) : authored;
    original.issues.push(...savedIssues);
    // The conflict digest identifies the editable text, before even the legacy collage
    // cleanup. A sheet/scene projection may derive new text but cannot authorize the old draft.
    const conflict = recordOf(segment.productionClipProjection).outfitPromptConflict;
    const stale = conflict && cleaned.prompt !== segment.prompt
        ? compileReferenceSubmission(project, segment).issues.find(issue => issue.code === "shot_outfit_prompt_stale")
        : original.issues.find(issue => issue.code === "shot_outfit_prompt_stale");
    if (stale && !original.issues.some(issue => issue.code === stale.code)) original.issues.push(stale);
    // Preserve both keys for snapshot verification even when one no longer occupies a model slot.
    const editableReferences = original.sceneReferenceAliases ? compileReferenceSubmission(project, source).references : original.references;
    if (!composite) return { compilation: original, composite: null, editableReferences };
    const effectiveSegment = { ...cleaned, taskMode, referenceBindings: composite.bindings };
    const mappedPrompt = legacyCompositeSlots || original.authoredReferencePrompt !== undefined
        ? remapCompositePrompt(original.authoredReferencePrompt ?? String(cleaned.prompt || ""), composite, original.references, compileReferenceSubmission(project, effectiveSegment).references)
        : composite.mappedPrompt;
    const directive = storyboardCompositeDirective(composite);
    const prompt = mappedPrompt.includes(directive)
        ? mappedPrompt
        : /^detailed_description\s*[:：]/m.test(mappedPrompt)
            ? appendToSection(mappedPrompt, "detailed_description", directive)
            : `${mappedPrompt.trimEnd()}\n\n${directive}`;
    const compilation = compileReferenceSubmission(project, { ...effectiveSegment, prompt }, sceneOptions);
    for (const issue of original.issues.filter(issue => issue.code === REFERENCE_PROMPT_IDENTITY_ISSUE || issue.code === "prompt_subject_reference_conflict" || issue.code === "shot_outfit_prompt_stale" || issue.code === "shot_outfit_directive_conflict")) {
        if (!compilation.issues.some(found => found.code === issue.code && found.message === issue.message)) compilation.issues.push(issue);
    }
    return { compilation, composite, editableReferences: original.references };
}

function withoutLegacyQuickStoryboard(segment: H3Segment): H3Segment {
    const isLegacyCollage = (value: unknown) => {
        const reference = recordOf(value);
        const tags = Array.isArray(reference.tags) ? reference.tags.map(String) : [];
        const bindingId = String(reference.id || reference.bindingId || "");
        const label = String(reference.label || reference.name || "");
        return String(reference.role || "") === "other" && label === "快速分镜宫格"
            && (tags.includes("quick-storyboard") || bindingId.startsWith("quick-storyboard-"));
    };
    const prompt = String(segment.prompt || "").replace(/^Quick storyboard order: It contains exactly \d+ storyboard panels arranged .*?Do not reproduce the storyboard panels as a collage\.$/gim, "").trim();
    const referenceBindings = Array.isArray(segment.referenceBindings) ? segment.referenceBindings.filter((item) => !isLegacyCollage(item)) : segment.referenceBindings;
    const refItems = Array.isArray(segment.refItems) ? segment.refItems.filter((item) => !isLegacyCollage(item)) : segment.refItems;
    const refs = segment.refs ? Object.fromEntries(Object.entries(segment.refs).map(([key, value]) => [key, Array.isArray(value) ? value.filter((item) => !isLegacyCollage(item)) : value])) : segment.refs;
    return { ...segment, prompt, referenceBindings, refItems, refs };
}

/** 场景色卡已在撰写期写进可见正文；生成链路只返回引用映射后的正文，不再追加任何文字。 */
export function h3ScenePrompt(_project: Record<string, unknown>, _segment: H3Segment, compilation: ReturnType<typeof compileReferenceSubmission>) {
    return compilation.compiledPrompt;
}

/**
 * refItems is the canonical order produced by the canvas ref slots.
 * Do not sort by the legacy optional `order` field: older entries may have
 * stale values or no value at all, while the array position is what the UI
 * and prompt's Image N numbering represent.
 */
export function collectH3Refs(segment: H3Segment, project: Record<string, unknown> = {}) {
    return compileReferenceSubmission(project, segment).references.map((reference) => ({ ...reference, type: reference.mediaType, name: reference.label } as H3Ref));
}

const LEGACY_QUICK_STORYBOARD_LINE = /^Quick storyboard order: It contains exactly \d+ storyboard panels arranged .*?Do not reproduce the storyboard panels as a collage\.$/gim;
const PROMPT_TAG = /<\s*(subject|picture|video|audio)\s+(\d+)\s*>/giu;

/** 把标签大小写/空格与引用编号归一，只比较正文文字与引用结构；编号映射、重复场景槽位折叠均属合法。 */
export function normalizePromptInvariant(prompt: string) {
    return String(prompt || "").replace(PROMPT_TAG, (_marker, kind: string) => `<${kind[0].toUpperCase()}${kind.slice(1).toLowerCase()} @>`);
}

/** 保存正文即最终正文：除引用编号映射、旧编译器说明清理和显式合图槽位说明外，任何文字改写直接拒绝。 */
export function assertPromptBodyInvariant(saved: string, submitted: string, allowedCompositeDirective?: string) {
    const strip = (text: string) => {
        let cleaned = normalizePromptInvariant(String(text || "")).replace(LEGACY_QUICK_STORYBOARD_LINE, "");
        if (allowedCompositeDirective) cleaned = cleaned.replace(normalizePromptInvariant(allowedCompositeDirective), "");
        return cleaned.replace(/\s+/g, " ").trim();
    };
    const before = strip(saved);
    const after = strip(submitted);
    if (before === after) return;
    let at = 0;
    while (at < before.length && at < after.length && before[at] === after[at]) at++;
    const snippet = (after.slice(Math.max(0, at - 24), at + 48) || after.slice(0, 72)).replace(/\s+/g, " ").trim();
    throw Object.assign(new Error(`PROMPT_BODY_MUTATED: 提交正文相对保存正文出现非引用映射的文字改写（位置 ${at} 附近：「${snippet}」）；请检查撰写期正文与显式槽位说明`),
        { code: "PROMPT_BODY_MUTATED", position: at });
}

function appendToSection(prompt: string, section: string, line: string) {
    const sections = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
    const match = prompt.match(new RegExp(`^${section}\\s*[:：]`, "m"));
    if (!match) return `${prompt.trim()}\n\n${section}:\n${line}\n`;
    const start = (match.index || 0) + match[0].length;
    const after = prompt.slice(start);
    const next = after.match(new RegExp(`\\n(${sections.filter((item) => item !== section).join("|")})\\s*[:：]`));
    const at = next ? start + (next.index || 0) : prompt.length;
    return `${prompt.slice(0, at).trimEnd()}\n${line}\n${prompt.slice(at).trimStart()}`;
}
