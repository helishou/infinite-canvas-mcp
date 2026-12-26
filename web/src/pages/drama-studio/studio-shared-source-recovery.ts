import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

type Create = Extract<ProductionOperation, { type: "create_manual_director_asset" }>;
type Row = Record<string, unknown>;
const row = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
const rev = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export type SourceCandidate = {
    key: string; name: string; aliases: string[]; kind: string; sourceType: string; reason: string; storageKey: string; adopted?: boolean;
    dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string;
    identityRevision?: number; sourceRevision?: number; selectable: boolean;
};
export type SourceOptions = { candidates: SourceCandidate[]; allowIndependent: boolean; message: string };
export type SourceChoice = { candidate: SourceCandidate } | { independent: true };
export type SourceCommand = { episodeId: string; expectedRevision: number; ops: ProductionOperation[]; operationId: string };
type Scope = { dramaId: string; projectId: string };
const tuple = (c: Omit<SourceCandidate, "key">) => [c.dramaId, c.sourceProjectId, c.sourceNodeId, c.assetId];
const eligibleOp = (ops: ProductionOperation[]): Create | undefined => {
    const op = ops[0];
    if (ops.length !== 1 || op?.type !== "create_manual_director_asset" || op.assetPlan.kind !== "character"
        || op.registryKind !== "character" || op.assetPlan.sharedSource || op.subject) return;
    return op;
};

/** Only an actionable structured diagnostic for the exact single episode operation can authorize an edit. */
export function sourceOptions(raw: unknown, ops: ProductionOperation[], scope: Scope): SourceOptions | undefined {
    if (!eligibleOp(ops)) return;
    const diagnostics = row(raw).diagnostics;
    if (!Array.isArray(diagnostics)) return;
    const allowed = new Set(["CHARACTER_SHARED_SOURCE_AMBIGUOUS", "CHARACTER_ALREADY_IN_EPISODE", "CHARACTER_ALREADY_IN_PRODUCTION",
        "SHARED_SOURCE_SELECTION_STALE", "SHARED_SOURCE_MISSING", "SHARED_SOURCE_AMBIGUOUS", "SHARED_SOURCE_CONFLICT"]);
    const actionable = diagnostics.map(row).filter(d => allowed.has(str(d.code)) && d.opIndex === 0 && d.opType === "create_manual_director_asset"
        && row(d.resolution).committed === false && row(d.resolution).version === 1
        && row(d.resolution).action === "retry_create_with_shared_source" && Array.isArray(d.candidates));
    if (actionable.length !== 1) return;
    const d = actionable[0];
    const candidates: SourceCandidate[] = (d.candidates as unknown[]).map(raw => {
        const x = row(raw); const c = {
            name: str(x.name), kind: str(x.kind), sourceType: str(x.sourceType), reason: str(x.reason),
            aliases: Array.isArray(x.aliases) ? x.aliases.map(str).filter(Boolean) : [],
            storageKey: /^image:[^/?#]+$/.test(str(x.storageKey)) ? str(x.storageKey) : "", adopted: typeof x.adopted === "boolean" ? x.adopted : undefined,
            dramaId: str(x.dramaId), sourceProjectId: str(x.sourceProjectId), sourceNodeId: str(x.sourceNodeId), assetId: str(x.assetId),
            identityRevision: rev(x.identityRevision) ? x.identityRevision : undefined, sourceRevision: rev(x.sourceRevision) ? x.sourceRevision : undefined,
            selectable: x.selectable === true && x.sourceType === "library" && x.kind === "character" && rev(x.identityRevision)
                && rev(x.sourceRevision) && Boolean(scope.dramaId && scope.projectId) && scope.dramaId === x.dramaId && scope.projectId === x.sourceProjectId && Boolean(str(x.sourceNodeId) && str(x.assetId)),
        };
        return { ...c, key: JSON.stringify(tuple(c)) };
    });
    const counts = new Map<string, number>();
    for (const c of candidates) counts.set(c.key, (counts.get(c.key) || 0) + 1);
    for (const c of candidates) if (counts.get(c.key)! > 1) c.selectable = false;
    return { candidates, message: str(d.message), allowIndependent: row(d.resolution).allowIndependent === true };
}

export function selectedSourceCommand(original: SourceCommand, options: SourceOptions, choice: SourceChoice, operationId: string): SourceCommand {
    const op = eligibleOp(original.ops);
    if (!op || operationId === original.operationId) throw Error("INVALID_SOURCE_OPERATION");
    if ("independent" in choice) {
        if (!options.allowIndependent) throw Error("INVALID_SOURCE_DECISION");
        const separate = { ...op, sourceDecision: "create_independent" as const };
        return { ...original, operationId, ops: [separate] };
    }
    const c = options.candidates.find(candidate => candidate.key === choice.candidate.key);
    if (!c?.selectable || c.identityRevision !== choice.candidate.identityRevision || c.sourceRevision !== choice.candidate.sourceRevision) throw Error("STALE_SOURCE_SELECTION");
    const { dramaId, sourceProjectId, sourceNodeId, assetId } = c;
    const selected = { ...op, sourceSelection: { identityRevision: c.identityRevision!, sourceRevision: c.sourceRevision! },
        assetPlan: { ...op.assetPlan, sharedSource: { dramaId, sourceProjectId, sourceNodeId, assetId } } };
    return { ...original, operationId, ops: [selected] };
}

/** A 200 response or even a later revision alone is not proof that this identity was applied. */
export function receiptContainsSource(command: SourceCommand, value: unknown) {
    const op = command.ops[0]; const record = row(value);
    if (record.episodeId !== command.episodeId || op?.type !== "create_manual_director_asset" || !rev(record.revision) || record.revision <= command.expectedRevision) return false;
    const plans = row(row(row(record.draft).director).source).asset_plan;
    if (!Array.isArray(plans)) return false;
    const source = op.assetPlan.sharedSource;
    return plans.some(item => {
        const plan = row(item), actual = row(plan.sharedSource);
        return plan.kind === op.assetPlan.kind && (source
            ? plan.id === source.assetId && (["dramaId", "assetId", "sourceProjectId", "sourceNodeId"] as const).every(k => actual[k] === source[k])
            : plan.id === op.assetPlan.id && !plan.sharedSource);
    });
}

export type StudioSourceRecovery = {
    name: string; episodeId: string; options: SourceOptions;
    apply: (choice: SourceChoice) => Promise<void>;
    refresh: () => Promise<SourceOptions>;
};
export type HandleSourceRecovery = (issue: StudioSourceRecovery) => Promise<"applied" | "skip">;
