type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];

/** The authored order is stable across projections; callers must not reorder the source itself. */
export function productionShotsInOrder<T extends Row>(shots: readonly T[]): T[] {
    return [...shots].sort((left, right) => Number(left.story_order ?? 0) - Number(right.story_order ?? 0));
}

/** Display ordinals belong to the current authored order, never to an ID suffix. */
export function productionNumbering(source: Row) {
    const sourceShots = productionShotsInOrder(rows(source.shots));
    const shotById = new Map(sourceShots.map((shot, index) => [String(shot.id), { shot, shotNumber: index + 1 }]));
    const fps = Number(source.fps_num || 24) / Number(source.fps_den || 1);
    const clips = rows(source.segments).map((segment, index) => {
        const shots = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map((id: string, localIndex: number) => {
            const entry = shotById.get(String(id));
            return { shotId: String(id), shotNumber: entry?.shotNumber ?? null, shotInClip: localIndex + 1,
                title: String(entry?.shot.title || ""), duration: Number(entry?.shot.duration_frames ?? (Number(entry?.shot.end_frame) - Number(entry?.shot.start_frame))) / fps || 0 };
        });
        return { segmentId: String(segment.id), clipNumber: index + 1, title: String(segment.title || segment.summary || shots.map((shot: { title: string }) => shot.title).join(" / ")),
            shotCount: shots.length, duration: shots.reduce((total: number, shot: { duration: number }) => total + shot.duration, 0), shots };
    });
    return { clips, shots: sourceShots.map((shot, index) => {
        const memberships = clips.flatMap(clip => clip.shots.filter((entry: { shotId: string }) => entry.shotId === String(shot.id)).map((entry: { shotInClip: number }) => ({ segmentId: clip.segmentId, clipNumber: clip.clipNumber, shotInClip: entry.shotInClip })));
        return { shotId: String(shot.id), shotNumber: index + 1, title: String(shot.title || ""), memberships };
    }) };
}

export type ProductionNumbering = ReturnType<typeof productionNumbering>;
export type ProductionTargetSelector = { targetId?: string; targetName?: string; clipNumber?: number; shotNumber?: number; shotInClip?: number };

const normalizeName = (value: unknown) => String(value ?? "").replace(/\s+/g, "").toLocaleLowerCase();

/** 主体名称可能存于 subject 本身，也可能通过 entityRef 指向角色/场景/资产登记表。 */
function subjectNames(source: Row, subject: Row): string[] {
    const labels: string[] = [];
    const collect = (row: Row | undefined, keys: string[]) => {
        if (!row) return;
        for (const key of keys) if (typeof row[key] === "string" && row[key].trim()) labels.push(String(row[key]));
    };
    collect(subject, ["display_name", "name", "title"]);
    const ref = subject.entityRef && typeof subject.entityRef === "object" ? subject.entityRef as Row : {};
    const registry = ref.kind === "scene" ? source.scene_registry : ref.kind === "character" ? source.character_registry : [];
    collect(rows(registry).find(row => String(row.id) === String(ref.id)), ["display_name", "name", "title"]);
    const asset = rows(source.asset_cards).find(row => String(row.id) === String(ref.id)) || rows(source.asset_plan).find(row => String(row.id) === String(ref.id));
    collect(asset, ["asset_name", "display_name", "name"]);
    return labels;
}

/** 名称定位只作为稳定 ID 与展示编号之外的第三入口；歧义一律要求改回 targetId。 */
function resolveTargetByName(source: Row, view: string, targetName: string): string {
    const wanted = normalizeName(targetName);
    if (!wanted) throw new Error("TARGET_NAME_INVALID: 名称不能为空");
    const numbering = productionNumbering(source);
    const candidates: Array<{ id: string; labels: string[] }> = view === "subject_workbench"
        ? rows(source.subject_registry).map(row => ({ id: String(row.id), labels: subjectNames(source, row) }))
        : view === "shot_workbench"
            ? numbering.shots.map(row => ({ id: row.shotId, labels: [row.title] }))
            : numbering.clips.map(row => ({ id: row.segmentId, labels: [row.title] }));
    const exact = candidates.filter(row => row.labels.some(label => normalizeName(label) === wanted));
    const matched = exact.length ? exact : candidates.filter(row => row.labels.some(label => normalizeName(label).includes(wanted)));
    if (!matched.length) throw new Error(`TARGET_NAME_NOT_FOUND: 未找到名为「${targetName}」的目标；可读取 production_get({view:"numbering"}) 或 production_get_source({sourceSection:"subject_registry"}) 核对名称`);
    if (matched.length > 1) throw new Error(`TARGET_NAME_AMBIGUOUS: 「${targetName}」匹配 ${matched.length} 个目标（${matched.slice(0, 8).map(row => row.id).join("、")}），请改用返回的稳定 targetId`);
    return matched[0].id;
}

export function resolveProductionTarget(source: Row, view: string, selector: ProductionTargetSelector): string {
    const { targetId, targetName, clipNumber, shotNumber, shotInClip } = selector;
    const numbers = [clipNumber, shotNumber, shotInClip].filter(number => number !== undefined);
    if (targetId) {
        if (targetName !== undefined || numbers.length) throw new Error("TARGET_SELECTOR_CONFLICT: 稳定 ID、名称与展示编号只能选一种定位方式");
        return targetId;
    }
    if (targetName !== undefined) {
        if (numbers.length) throw new Error("TARGET_SELECTOR_CONFLICT: 名称与展示编号只能选一种定位方式");
        return resolveTargetByName(source, view, targetName);
    }
    for (const number of numbers) if (number !== undefined && (!Number.isInteger(number) || number < 1)) throw new Error("TARGET_SELECTOR_INVALID: 编号必须是从 1 开始的整数");
    const numbering = productionNumbering(source);
    if (view === "clip_workbench" && clipNumber !== undefined && shotNumber === undefined && shotInClip === undefined) {
        const clip = numbering.clips[clipNumber - 1];
        if (clip) return clip.segmentId;
    } else if (view === "shot_workbench") {
        if (shotNumber !== undefined && clipNumber === undefined && shotInClip === undefined) {
            const shot = numbering.shots[shotNumber - 1];
            if (shot) return shot.shotId;
        } else if (clipNumber !== undefined && shotInClip !== undefined && shotNumber === undefined) {
            const shot = numbering.clips[clipNumber - 1]?.shots[shotInClip - 1];
            if (shot) return shot.shotId;
        }
    }
    throw new Error("TARGET_SELECTOR_INVALID: 请指定有效 targetId，或 Clip 的 clipNumber，或镜头的 shotNumber / clipNumber + shotInClip；编号从 1 开始");
}
