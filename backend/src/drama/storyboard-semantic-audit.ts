/** Optional independent semantic audit for episode-owned source. The text
 * anchor is a locator, not evidence that visible actions were staged. An
 * independent model may identify omissions; only a narrow additive patch to
 * the cited shot is permitted. No model call is triggered by name matching. */
import { createHash } from "node:crypto";
import { mergeDecisionReplies, type DecisionReply, type LayeredInput, type StoryboardBatch } from "./storyboard-layers.js";
import { normalizeChapterDemandTrailingCommas } from "@basketikun/canvas-agent/drama/chapter-demand";

type Shot = { index: number; sourceQuote: string; action: string; visible: string[]; offscreen: string[]; props: string[]; scene: string; dialogue: string; speaker: string };
type Omission = { index: number; evidence: string; missingAction: string; visible: string[]; offscreen: string[]; props: string[] };
type Review = { index: number; reason: string };
type Verdict = { omissions: Omission[]; review: Review[] };
export type SemanticAuditReceipt = {
    digest: string;
    status: "audited_pass" | "repair_pending" | "repair_applied" | "review_required";
    verdict?: Verdict;
    repairedRaw?: string;
    detail?: string;
};
export type SemanticAuditSummary = {
    status: "not_requested" | "model_audited" | "review_required" | "repair_applied_unverified";
    batchesAudited: number;
    repairedBatches: number;
    reviewBatches: number;
    reviews: Array<{ batchIndex: number; shotIndex?: number; reason: string }>;
    semanticVerified: false;
};

function json(raw: string): any {
    const candidate = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, "").replace(/\s*\x60\x60\x60$/, "");
    try { return JSON.parse(normalizeChapterDemandTrailingCommas(candidate)); }
    catch { throw new Error("语义核对回包不是独立 JSON 对象"); }
}
const isObject = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const onlyKeys = (obj: Record<string, unknown>, allowed: string[]) => Object.keys(obj).every(key => allowed.includes(key));
function uniqueIds(value: unknown, allowed: Set<string>): string[] {
    if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !allowed.has(item)) || new Set(value).size !== value.length)
        throw new Error("语义核对含不合法、重复或未登记 ID");
    return value;
}
function text(value: unknown, field: string, max = 600): string {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`语义核对缺有效 ${field}`);
    return value.trim();
}
function shots(reply: DecisionReply, batch: StoryboardBatch, input: LayeredInput): Shot[] {
    return mergeDecisionReplies([reply], [batch], input).scenes.flatMap(scene => scene.beats.map(beat => ({
        index: 0, sourceQuote: beat.sourceQuote || "", action: beat.action || beat.visual,
        visible: beat.characterIds || [], offscreen: beat.offscreenCharacterIds || [], props: beat.propIds || [],
        scene: scene.sceneName || scene.environmentId, dialogue: beat.dialogue || "", speaker: beat.speaker || "",
    }))).map((shot, index) => ({ ...shot, index }));
}
function parseVerdict(raw: string, current: Shot[], input: LayeredInput): Verdict {
    const root = json(raw);
    if (!isObject(root) || !onlyKeys(root, ["shots"]) || !Array.isArray(root.shots) || root.shots.length !== current.length)
        throw new Error("语义核对须逐镜返回完整判定");
    const omissions: Omission[] = [], review: Review[] = [], seen = new Set<number>();
    const characters = new Set((input.characterRefs || []).map(row => row.id));
    const props = new Set((input.propRefs || []).map(row => row.id));
    for (const row of root.shots) {
        if (!isObject(row) || !Number.isInteger(row.index) || !current[row.index] || seen.has(row.index)) throw new Error("语义核对镜号无效或重复");
        seen.add(row.index);
        const shot = current[row.index];
        if (row.status === "covered" && onlyKeys(row, ["index", "status"])) continue;
        if (row.status === "review" && onlyKeys(row, ["index", "status", "reason"])) {
            review.push({ index: row.index, reason: text(row.reason, "reason") }); continue;
        }
        if (row.status !== "omission" || !onlyKeys(row, ["index", "status", "evidence", "missingAction", "visible", "offscreen", "props"])) throw new Error("语义核对判定无效");
        const evidence = text(row.evidence, "evidence");
        if (!shot.sourceQuote.includes(evidence)) throw new Error("遗漏证据必须是当前镜头原文中的逐字片段");
        const visible = uniqueIds(row.visible, characters);
        const offscreen = uniqueIds(row.offscreen, characters);
        const propIds = uniqueIds(row.props, props);
        if (visible.some(id => offscreen.includes(id) || shot.offscreen.includes(id) || shot.visible.includes(id))
            || offscreen.some(id => shot.visible.includes(id) || shot.offscreen.includes(id))
            || propIds.some(id => shot.props.includes(id))) throw new Error("语义补丁不能调换已有分类或重复既有绑定");
        if (typeof row.missingAction !== "string" || row.missingAction.length > 600) throw new Error("缺少动作描述");
        const missingAction = row.missingAction.trim();
        if (!missingAction && !visible.length && !offscreen.length && !propIds.length) throw new Error("无有效遗漏项");
        omissions.push({ index: row.index, evidence, missingAction, visible, offscreen, props: propIds });
    }
    return { omissions, review };
}

function buildAuditPrompt(current: Shot[], input: LayeredInput): string {
    return [
        "【独立原文语义核对】逐镜比较 sourceQuote 与现有 action、出镜/画外发声/道具 ID、场景、台词；区分叙事提及、真实动作及画外音。无对白人物的反应也要核对。禁止凭名字命中断定出现。只输出 JSON。",
        "每镜必须有判定。covered 仅用于完整；omission 仅用于同镜可添加的确切遗漏（真实动作/实际出镜、画外发声或道具），逐字 evidence 必须来自该镜 sourceQuote；无法确定身份、场景错误、删改已有绑定、镜间调度错误、台词错误或不确定内容，用 review 并说明，不擅自改稿。不可凭空产生 ID。",
        'JSON: {"shots":[{"index":0,"status":"covered"},{"index":1,"status":"omission","evidence":"原文逐字片段","missingAction":"遗漏动作或空串","visible":[],"offscreen":[],"props":[]},{"index":2,"status":"review","reason":"原因"}]}',
        JSON.stringify({ characters: input.characterRefs || [], props: input.propRefs || [], scenes: input.sceneRefs || input.environments, shots: current }),
    ].join("\n");
}
function repairRaw(raw: string, verdict: Verdict): string {
    const root = json(raw);
    if (!isObject(root) || !Array.isArray(root.scenes)) throw new Error("局部修复必须保留原分镜结构");
    const beats = root.scenes.flatMap((scene: any) => scene.beats);
    for (const gap of verdict.omissions) {
        const beat = beats[gap.index];
        if (!isObject(beat)) throw new Error("局部修复镜号不在审查范围");
        if (gap.missingAction) {
            // Existing action is immutable; append only the independently
            // audited missing action. No second paid model call is necessary.
            const previous = String(beat.action || beat.visual || "").trim();
            beat.action = [previous, gap.missingAction].filter(Boolean).join("；");
            if (typeof beat.visual === "string") beat.visual = [beat.visual, gap.missingAction].filter(Boolean).join("；");
        }
        // A previously produced visual prompt is not evidence for the newly
        // added action/subject; let the existing expansion/writer path derive it.
        delete beat.imagePrompt;
        delete beat.videoPrompt;
        delete beat.image_prompt;
        delete beat.video_prompt;
        beat.character_ids = [...beat.character_ids, ...gap.visible];
        beat.offscreen_character_ids = [...beat.offscreen_character_ids, ...gap.offscreen];
        beat.prop_ids = [...beat.prop_ids, ...gap.props];
    }
    return JSON.stringify(root);
}

/** Resume after persisted audit: never call the auditor again for a completed
 * receipt. A pending local repair is isolated from decision generation. Model verdicts remain explicitly unverified by
 * independent execution or ASR. */
export async function auditStoryboardBatch(args: {
    input: LayeredInput; batch: StoryboardBatch; reply: DecisionReply; modelKey: string;
    prior?: SemanticAuditReceipt;
    save: (receipt: SemanticAuditReceipt) => void;
    generate: (prompt: string, phase: "audit") => Promise<string>;
    isStale?: (error: unknown) => boolean;
}): Promise<SemanticAuditReceipt> {
    const { input, batch, reply, generate, save } = args;
    if (!batch.originalSpan) throw new Error("语义核对需要已核实的本集原文归属");
    const current = shots(reply, batch, input);
    const digest = createHash("sha256").update(JSON.stringify([1, args.modelKey, reply.raw, current, input.characterRefs, input.propRefs, input.sceneRefs || input.environments])).digest("hex");
    let receipt = args.prior?.digest === digest ? args.prior : undefined;
    if (receipt && receipt.status !== "repair_pending") return receipt;
    try {
        if (!receipt) {
            const verdict = parseVerdict(await generate(buildAuditPrompt(current, input), "audit"), current, input);
            receipt = { digest, verdict, status: verdict.omissions.length ? "repair_pending" : verdict.review.length ? "review_required" : "audited_pass" };
            save(receipt);
        }
        if (receipt.status !== "repair_pending") return receipt;
        const verdict = receipt.verdict!;
        const repairedRaw = repairRaw(reply.raw, verdict);
        // Reuse the same strict parser and complete textual coverage checks.
        shots({ ...reply, raw: repairedRaw }, batch, input);
        receipt = { ...receipt, repairedRaw, status: verdict.review.length ? "review_required" : "repair_applied" };
        save(receipt);
        return receipt;
    } catch (error) {
        if (args.isStale?.(error)) throw error;
        const failure: SemanticAuditReceipt = { digest, status: "review_required", verdict: receipt?.verdict,
            detail: String(error instanceof Error ? error.message : error).slice(0, 1000) };
        save(failure);
        return failure;
    }
}

export function summarizeSemanticAudits(receipts: SemanticAuditReceipt[], enabled: boolean): SemanticAuditSummary {
    const repairedBatches = receipts.filter(r => r.repairedRaw).length;
    const reviewBatches = receipts.filter(r => r.status === "review_required" || r.status === "repair_pending").length;
    return { status: !enabled || !receipts.length ? "not_requested" : reviewBatches ? "review_required" : repairedBatches ? "repair_applied_unverified" : "model_audited",
        batchesAudited: receipts.length, repairedBatches, reviewBatches,
        reviews: receipts.flatMap((receipt, batchIndex) => [
            ...(receipt.verdict?.review || []).map(row => ({ batchIndex, shotIndex: row.index, reason: row.reason })),
            ...(receipt.detail ? [{ batchIndex, reason: receipt.detail }] : []),
        ]).slice(0, 50),
        semanticVerified: false };
}
