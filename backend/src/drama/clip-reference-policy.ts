import { stableReferenceId } from "@basketikun/canvas-agent/reference-contract";
import { canonicalProduction, type DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { referencePolicyMediaKey } from "./reference-policy-media.js";
import { shotOutfits } from "./shot-outfits.js";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";

type Row = Record<string, any>;
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : [];
const ids = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && !!id))] : [];

// The derivation hashes the Clip ID into each binding. Match by authored
// subject/Picture identity (or the source asset for legacy slots), not by pixels.
const slot = (row: Row) => canonicalProduction(row.subjectId && row.pictureBindingId
    ? [row.subjectId, row.pictureBindingId, row.role, row.usage]
    : [row.assetId, row.mediaType, row.role, row.usage]);

function stableMergedOrder(sequences: readonly string[][], conflict: (reason: string) => never) {
    const incoming = new Map<string, number>(), outgoing = new Map<string, Set<string>>();
    for (const seq of sequences) {
        for (const id of seq) if (!incoming.has(id)) incoming.set(id, 0);
        for (let i = 1; i < seq.length; i++) {
            const next = outgoing.get(seq[i - 1]) ?? new Set<string>();
            if (next.has(seq[i])) continue;
            next.add(seq[i]); outgoing.set(seq[i - 1], next);
            incoming.set(seq[i], incoming.get(seq[i])! + 1);
        }
    }
    const order: string[] = [];
    while (incoming.size) {
        const id = [...incoming].find(([, count]) => !count)?.[0];
        if (!id) conflict("参考图排序相互冲突");
        order.push(id); incoming.delete(id);
        for (const next of outgoing.get(id) ?? []) incoming.set(next, incoming.get(next)! - 1);
    }
    return order;
}

/** A repartition changes coverage and IDs, but does not authorize dropping Clip references. */
export function inheritClipReferencePolicy(director: DirectorProduction, parents: Row[],
    target: { id: string; shotIds: string[] }, conflict: (reason: string) => never, retainOldIds = false, priorDirector: DirectorProduction = director) {
    const configured = parents.filter(parent => Object.keys(record(parent.referenceOverrides)).length);
    if (!configured.length) return;
    const shots = rows(director.source.shots);
    const derive = (id: string, shotIds: string[], sourceDirector = director) => {
        // The ready and placeholder lists may be capped differently; keep valid
        // identities from both without materializing either list into the source.
        const bindings = [false, true].flatMap(includeMissing =>
            deriveSegmentReferenceBindings(sourceDirector.source, sourceDirector, id, shotIds, rows(sourceDirector.source.shots), undefined, includeMissing).bindings);
        return [...new Map(bindings.map(binding => [String(binding.id), binding])).values()];
    };
    const next = derive(target.id, target.shotIds);
    const targetShots = new Set(target.shotIds);
    const subjects = new Set([
        ...next.map(row => String(row.subjectId || "")),
        ...shots.filter(shot => targetShots.has(String(shot.id))).flatMap(shot =>
            rows(shot.subject_usages).map(usage => String(usage.subjectId || ""))),
    ].filter(Boolean));
    const shotLookOwners = shotOutfits(director.source, target.shotIds).owners;
    const projectedLooks = new Map<string, string>();
    const bySlot = new Map(next.map(row => [slot(row), row]));
    const additions = new Map<string, Row>(), exclusions = new Map<string, Row>(), looks = new Map<string, Row>();
    const authoredByKey = new Map<string, string>(), idToUse = new Map<string, string>(), choices = new Map<string, boolean>();
    const requested: string[][] = [];
    const profiles = configured.map(parent => {
        const policy = record(parent.referenceOverrides), coverage = ids(parent.shot_ids);
        const old = derive(String(parent.id), coverage, priorDirector);
        const isInteriorAnchor = (row: Row) => !retainOldIds && (
            row.usage === "first_frame" && coverage[0] !== target.shotIds[0]
            || row.usage === "last_frame" && coverage.at(-1) !== target.shotIds.at(-1));
        const oldById = new Map(old.map(row => [String(row.id), row]));
        const counts = new Map<string, number>();
        for (const row of old) counts.set(row.assetId, (counts.get(row.assetId) ?? 0) + 1);
        for (const row of old) {
            if (counts.get(row.assetId) === 1) {
                const legacy = stableReferenceId("binding", String(parent.id) + ":" + String(row.assetId));
                if (!oldById.has(legacy)) oldById.set(legacy, row);
            }
        }
        const authoredAliases = new Map<string, string>(), outOfScope = new Set<string>();
        for (const row of rows(policy.additions)) {
            const id = String(row.id || ""), key = referencePolicyMediaKey(row);
            if (!id || !key) continue;
            if (isInteriorAnchor(row)) {
                // A split keeps the original exterior anchors on their side.
                // A merge cannot quietly turn an existing interior anchor
                // into either the first/last frame or an ordinary reference.
                if (parents.length > 1) {
                    conflict("合并后有手工首尾帧落在段内，请先调整该参考的用途");
                }
                outOfScope.add(id);
                continue;
            }
            const derived = oldById.get(id);
            // The H3 replace path stores a full list. Its unchanged derived
            // rows are snapshots, not requests to pin a Shot's image to every
            // new Clip. Rewrite their aliases below like any other derived ID.
            if (derived && referencePolicyMediaKey(derived) === key
                && String(derived.sourceNodeId || "") === String(row.sourceNodeId || "")) continue;
            if (idToUse.has(id) && idToUse.get(id) !== key) conflict("同一手工参考槽使用了不同素材");
            idToUse.set(id, key);
            const representative = authoredByKey.get(key) || id;
            const previous = additions.get(representative);
            if (previous && (previous.sourceNodeId !== row.sourceNodeId
                || canonicalProduction(previous.resultSelectionPolicy ?? null) !== canonicalProduction(row.resultSelectionPolicy ?? null))) {
                conflict("同一素材用途使用了不同来源或版本选择");
            }
            if (!previous) {
                authoredByKey.set(key, id); additions.set(id, row);
            }
            authoredAliases.set(id, representative);
        }
        return { policy, oldById, authoredAliases, outOfScope, isInteriorAnchor };
    });
    for (const { policy, oldById, authoredAliases, outOfScope, isInteriorAnchor } of profiles) {
        const translate = (id: string): string[] => {
            if (outOfScope.has(id)) return [];
            const authored = authoredAliases.get(id);
            if (authored) return [authored];
            const prior = oldById.get(id);
            if (!prior) return [id]; // An explicit/live group slot can retain its identity.
            const mapped = bySlot.get(slot(prior));
            if (!mapped) return retainOldIds ? [id] : [];
            if (retainOldIds && mapped.id !== id) return [String(mapped.id), id];
            return [String(mapped.id)];
        };
        const disabled = new Set(ids(policy.disabled).flatMap(translate));
        const order = [...new Set(ids(policy.order).flatMap(translate))];
        if (policy.mode === "manual") requested.push(order);
        for (const id of new Set([...order, ...disabled])) {
            if (choices.has(id) && choices.get(id) !== disabled.has(id)) conflict("同一参考图在原 Clip 的启用状态不同");
            choices.set(id, disabled.has(id));
        }
        for (const row of rows(policy.excluded)) {
            if (isInteriorAnchor(row)) continue;
            const key = referencePolicyMediaKey(row);
            if (key) exclusions.set(key, row);
        }
        for (const row of rows(policy.lookOverrides)) {
            const subjectId = String(row.subjectId || ""), to = String(row.toStorageKey || "");
            if (!subjects.has(subjectId) || !to) continue;
            const previous = projectedLooks.get(subjectId);
            // Explicit Shot selections already preserve different looks across
            // the new sequence. Only conflicting legacy Clip-wide choices block.
            if (previous && previous !== to && !shotLookOwners.has(subjectId)) conflict("同一角色在原 Clip 使用了不同的段级造型");
            projectedLooks.set(subjectId, to);
            looks.set(canonicalProduction(row), row);
        }
    }
    for (const key of exclusions.keys()) if (authoredByKey.has(key)) conflict("同一素材用途在原 Clip 中同时被添加和排除");
    const manual = profiles.some(({ policy }) => policy.mode === "manual");
    return structuredClone({ mode: manual ? "manual" : "auto", order: stableMergedOrder(requested, conflict),
        disabled: [...choices].filter(([, disabled]) => disabled).map(([id]) => id),
        additions: [...additions.values()], ...(exclusions.size ? { excluded: [...exclusions.values()] } : {}),
        ...(looks.size ? { lookOverrides: [...looks.values()] } : {}) });
}
