import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

/** Only inspect Shot addresses. A Subject, filename or spoken line may legitimately mention another episode. */
export function shotEpisodeMismatch(ops: ProductionOperation[], episodeNumber: number) {
    if (!Number.isInteger(episodeNumber) || episodeNumber <= 0) return undefined;
    for (const [index, op] of ops.entries()) {
        for (const [field, shotId] of shotAddresses(op)) {
            if (typeof shotId !== "string") continue;
            for (const match of shotId.matchAll(/(?:^|[-_])EP(\d+)(?=$|[-_.:]|s\d)/gi)) {
                if (Number(match[1]) !== episodeNumber) return {
                    code: "EPISODE_SHOT_MISMATCH", path: `ops.${index}.${field}`, targetId: shotId, severity: "error" as const,
                    message: `镜头 ${shotId} 标记为第 ${match[1]} 集，写入目标是第 ${episodeNumber} 集。请核对目标分集和镜头 ID；本批次未写入。`,
                };
            }
        }
    }
    return undefined;
}

type Address = [string, unknown];
const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value : [];
function* members(field: string, ids: unknown): Generator<Address> {
    if (Array.isArray(ids)) for (const [i, id] of ids.entries()) yield [`${field}.${i}`, id];
}
function* structuredShots(data: Record<string, any>, prefix = ""): Generator<Address> {
    for (const [i, shot] of rows(data.shots).entries()) yield [`${prefix}shots.${i}.id`, shot?.id];
    for (const [i, segment] of rows(data.segments).entries()) {
        yield* segmentShots(segment, `${prefix}segments.${i}.`);
    }
}
function* segmentShots(segment: Record<string, any> | undefined, prefix: string): Generator<Address> {
    yield* members(prefix + "shot_ids", segment?.shot_ids);
    for (const [i, binding] of rows(segment?.audio_bindings).entries())
        yield* members(`${prefix}audio_bindings.${i}.shotIds`, binding?.shotIds);
}
function* ledgerShots(value: Record<string, any> | undefined, prefix: string): Generator<Address> {
    yield [prefix + "shot_id", value?.shot_id];
    yield* members(prefix + "shot_ids", value?.shot_ids);
}
function* shotAddresses(op: ProductionOperation): Generator<Address> {
    const obj: Record<string, any> = op;
    for (const field of ["shotId", "targetShotId", "anchorShotId", "newShotId", "cameraShotId"]) if (field in op) yield [field, obj[field]];
    yield* members("shotIds", obj.shotIds);
    if (obj.shot) yield ["shot.id", obj.shot.id];
    yield* structuredShots(obj);
    if (obj.segment) yield* segmentShots(obj.segment, "segment.");
    for (const field of ["shotLooks", "keyframeBindings", "suggestions"]) {
        for (const [i, item] of rows(obj[field]).entries()) yield [`${field}.${i}.shotId`, item?.shotId];
    }
    if (op.type === "set_director_production") {
        const source = op.director.source;
        yield* structuredShots(source, "director.source.");
        for (const [i, row] of rows(source.utterances).entries()) for (const end of ["start", "end"])
            yield [`director.source.utterances.${i}.${end}.shotId`, row?.[end]?.shotId];
        const ledger = source.ledger as Record<string, unknown> | undefined;
        for (const collection of ["events", "requirements", "coverage"])
            for (const [i, item] of rows(ledger?.[collection]).entries())
                yield* ledgerShots(item, `director.source.ledger.${collection}.${i}.`);
        for (const id of Object.keys(op.director.shotInputs)) yield [`director.shotInputs.${id}`, id];
    }
    if (op.type === "edit_director_continuity") for (const [i, change] of op.changes.entries())
        yield* ledgerShots(change.value, `changes.${i}.value.`);
    if (op.type === "edit_director_shot" || op.type === "replace_director_clip_storyboard" || op.type === "replace_director_scene_storyboard" || op.type === "rebuild_director_scene_storyboard") {
        for (const id of Object.keys(op.shotInputs ?? {})) yield [`shotInputs.${id}`, id];
    }
    if (op.type === "patch_shot_inputs") for (const id of Object.keys(op.patch)) yield [`patch.${id}`, id];
    if (op.type === "patch_director_source") {
        if (op.entity === "shot") yield ["id", op.id];
        if (op.entity === "segment") yield* segmentShots(op.patch, "patch.");
    }
    if (op.type === "delete_shot" || op.type === "insert_shot") yield ["id", op.id];
    if (op.type === "reorder_shots") yield* members("ids", op.ids);
    if (op.type === "set_clip_group") yield* members("group.shotIds", op.group.shotIds);
    if (op.type === "select_director_result" && op.targetKind === "keyframe") yield ["targetId", op.targetId];
}
