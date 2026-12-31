/**
 * 导演源稿台词视图（web 本地纯函数，不依赖 canvas-agent dist）。
 *
 * 台词唯一真值是镜头自带的 `shot.dialogues[]`（{speaker,text}，随镜头归属，编辑也写这一处）。
 * 老稿只在 `source.utterances[]` + `shot.utterance_refs[]` 里存对白，这里只读兜底；
 * 说话人解析与 screenplayData 同款：speakerSubjectId → subject_registry.entityRef.id
 * → character_registry.name，缺失再回退 speakerName / speakerSubjectId。
 */
export type StudioSource = Record<string, any>;
export type StudioRow = Record<string, any>;

export const studioRows = (value: unknown): StudioRow[] =>
    Array.isArray(value)
        ? value.filter((x): x is StudioRow => Boolean(x) && typeof x === "object" && !Array.isArray(x))
        : [];

const studioStr = (value: unknown): string =>
    (typeof value === "string" || typeof value === "number") ? String(value) : "";

/** 一份源稿的只读索引。跨镜共享的是原始台词，展示顺序和去重仍由每个镜头自己决定。 */
export type SpeakerRegistry = {
    subjectById: Map<string, StudioRow>;
    charNameById: Map<string, string>;
    utteranceById: Map<string, StudioRow>;
    utterancesByStartShot: Map<string, StudioRow[]>;
};

export function speakerRegistryOf(source: StudioSource, subjects = studioRows(source.subject_registry)): SpeakerRegistry {
    const subjectById = new Map<string, StudioRow>();
    for (const s of subjects) {
        const id = studioStr(s.id);
        if (id) subjectById.set(id, s);
    }
    const charNameById = new Map<string, string>();
    for (const c of studioRows(source.character_registry)) {
        const id = studioStr(c.id);
        if (id) charNameById.set(id, studioStr(c.name));
    }
    const utteranceById = new Map<string, StudioRow>();
    const utterancesByStartShot = new Map<string, StudioRow[]>();
    for (const u of studioRows(source.utterances)) {
        const id = studioStr(u.id);
        if (id && !utteranceById.has(id)) utteranceById.set(id, u);
        const shotId = studioStr(u.start?.shotId);
        if (!shotId) continue;
        const group = utterancesByStartShot.get(shotId);
        if (group) group.push(u);
        else utterancesByStartShot.set(shotId, [u]);
    }
    return { subjectById, charNameById, utteranceById, utterancesByStartShot };
}

export function speakerNameOf(reg: SpeakerRegistry, u: StudioRow): string {
    const ref = reg.subjectById.get(studioStr(u.speakerSubjectId))?.entityRef as StudioRow | undefined;
    return reg.charNameById.get(studioStr(ref?.id))
        // 回填的老剧目把 speakerSubjectId 直接写成 character_registry.id（entity id），
        // subject_registry 为空时上面匹配不到——直接按 character_registry 显示角色名，别暴露 entity id。
        || reg.charNameById.get(studioStr(u.speakerSubjectId))
        || studioStr(u.speakerName)
        || studioStr(u.speakerSubjectId)
        || "未命名";
}

export type ShotUtteranceLine = {
    utteranceId?: string;
    speakerSubjectId?: string;
    speaker: string;
    text: string;
    reference?: StudioRow;
};

/**
 * 一个镜头的台词行。
 *
 * 唯一真值是镜头自带的 `shot.dialogues[{speaker,text}]`（详情面板编辑也写这一处，按镜归属，
 * 不需要 refs / 文字切分 / 跨镜覆盖）。只有在镜头没有自带台词时，才回退到老稿的
 * `source.utterances`（refs 或 utterance.start.shotId）——只读兜底，首次编辑后就会写成镜头台词。
 */
export function utterancesOfShot(
    source: StudioSource,
    shot: StudioRow,
    reg?: SpeakerRegistry,
): ShotUtteranceLine[] {
    const lines: ShotUtteranceLine[] = [];
    for (const d of studioRows(shot.dialogues)) {
        const text = studioStr(d.text).trim();
        if (!text) continue;
        lines.push({ speaker: studioStr(d.speaker) || "旁白", text });
    }
    if (lines.length) return lines;

    reg ??= speakerRegistryOf(source);
    const seen = new Set<string>();
    const refs = studioRows(shot.utterance_refs);
    if (refs.length) {
        for (const ref of refs) {
            const uid = studioStr(ref.utteranceId);
            if (!uid || seen.has(uid)) continue;
            // 拆镜产生的跨切对白按文字切片重复挂在多个镜头上；整句只在句首镜头（textStart 0）展示一次，
            // 后续镜头的切片引用不再重复整句台词。
            if (Number(ref.textStart || 0) > 0) continue;
            const u = reg.utteranceById.get(uid);
            if (!u) continue;
            const text = studioStr(u.text).trim();
            if (!text) continue;
            seen.add(uid);
            lines.push({
                utteranceId: uid,
                speakerSubjectId: studioStr(u.speakerSubjectId) || undefined,
                speaker: speakerNameOf(reg, u),
                text,
                reference: ref,
            });
        }
    } else {
        const shotId = studioStr(shot.id);
        for (const u of reg.utterancesByStartShot.get(shotId) || []) {
            const uid = studioStr(u.id);
            if (uid && seen.has(uid)) continue;
            const text = studioStr(u.text).trim();
            if (!text) continue;
            if (uid) seen.add(uid);
            lines.push({
                utteranceId: uid || undefined,
                speakerSubjectId: studioStr(u.speakerSubjectId) || undefined,
                speaker: speakerNameOf(reg, u),
                text,
            });
        }
    }
    return lines;
}

/** 全片台词行（对白逐字核查的镜头侧数据源）。 */
export function dialogueShotLinesOf(source: StudioSource): string[] {
    const reg = speakerRegistryOf(source);
    const lines: string[] = [];
    for (const shot of studioRows(source.shots)) {
        for (const line of utterancesOfShot(source, shot, reg)) {
            if (line.text) lines.push(line.text);
        }
    }
    return lines;
}
