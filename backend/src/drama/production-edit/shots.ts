import { rows as clipRows } from "../clip-storyboard.js";

import { isSubjectPromptAssembly, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";

import { projectDirector } from "../director.js";
import { type Op, record, refreshSource } from "./contract.js";

export function setShotKeyframes(draft: EpisodeProductionData, op: Op<"set_director_shot_keyframes">) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可编辑 Shot 关键帧");
    const shot = clipRows(draft.director.source.shots).find(item => item.id === op.shotId);
    if (!shot) throw new Error(`Shot ${op.shotId} 不存在`);
    shot.keyframes = structuredClone(op.keyframes);
    refreshSource(draft.director);
}

export function setShotUtterances(draft: EpisodeProductionData, op: Op<"set_director_shot_utterances">) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可编辑镜头对白");
    const source = draft.director.source as Record<string, any>;
    const shot = clipRows(source.shots).find(item => item.id === op.shotId);
    if (!shot) throw new Error(`Shot ${op.shotId} 不存在`);
    const subjects = new Set(clipRows(source.subject_registry).map((item: any) => String(item.id)));
    const utterances = clipRows(source.utterances).map((item: any) => ({ ...item }));
    // `next` filters this array without cloning its rows. Shared-utterance
    // edits mutate those rows in place, so keep an immutable baseline for
    // the no-op check or delivery-only edits compare equal to themselves.
    const originalUtterancesJson = JSON.stringify(utterances);
    const referencesByUtterance = new Map<string, Array<{ shot: Record<string, any>; ref: Record<string, any> }>>();
    const orderedShots = clipRows(source.shots);
    for (const other of orderedShots) for (const ref of clipRows(other.utterance_refs)) {
        const references = referencesByUtterance.get(String(ref.utteranceId)) || [];
        references.push({ shot: other, ref });
        referencesByUtterance.set(String(ref.utteranceId), references);
    }
    const keptIds = new Set(op.utterances.map(item => item.utteranceId).filter((item): item is string => Boolean(item)));
    const removedIds = new Set<string>();
    const unchangedShared = new Set<string>();
    const editedShared = new Map<string, { item: (typeof op.utterances)[number]; text: string; refs: Array<{ shotId: string; ref: Record<string, any> }> }>();
    const priorRefs = clipRows(shot.utterance_refs);
    for (const utterance of utterances) {
        const utteranceId = String(utterance.id), references = referencesByUtterance.get(utteranceId) || [];
        const owners = new Set(references.map(({ shot: ownerShot }) => String(ownerShot.id)));
        if (!owners.has(op.shotId)) continue;
        if (keptIds.has(utteranceId)) {
            if (owners.size <= 1) continue;
            // Shared utterances keep one canonical concatenated text. New Shot forms edit only
            // their own slice; old persisted drafts still submit the whole line plus manual cuts.
            const candidate = op.utterances.find(item => String(item.utteranceId || "") === utteranceId);
            const priorRef = priorRefs.find(ref => String(ref.utteranceId) === utteranceId);
            if (!candidate || !priorRef) throw new Error("对白 " + utteranceId + " 在本镜缺少有效引用，无法修改");
            const oldCharacters = Array.from(String(utterance.text));
            const oldStart = Number(priorRef.textStart), oldEnd = Number(priorRef.textEnd);
            const oldSegment = oldCharacters.slice(oldStart, oldEnd).join("");
            const currentCuts = references.slice(0, -1).map(({ ref }) => Number(ref.textEnd));
            const cutsUnchanged = !candidate.textCuts || candidate.textCuts.length === currentCuts.length
                && candidate.textCuts.every((cut, index) => cut === currentCuts[index]);
            const newCharacters = candidate.textMode === "segment"
                ? [...oldCharacters.slice(0, oldStart), ...Array.from(candidate.text), ...oldCharacters.slice(oldEnd)]
                : candidate.textMode === "partition" ? oldCharacters : Array.from(candidate.text);
            const newText = newCharacters.join("");
            const unchanged = candidate && priorRef
                && String(candidate.speakerSubjectId || "") === String(utterance.speakerSubjectId || "")
                && String(candidate.speakerName || "") === String(utterance.speakerName || "")
                && (candidate.textMode === "segment" ? String(candidate.text) === oldSegment : String(candidate.text) === String(utterance.text))
                && Number(candidate.localStartFrame) === Number(priorRef.localStartFrame)
                && Number(candidate.localEndFrame) === Number(priorRef.localEndFrame)
                && String(candidate.delivery ?? "") === String(utterance.delivery ?? "")
                && cutsUnchanged;
            if (unchanged) {
                unchangedShared.add(utteranceId);
                continue;
            }
            const textChanged = newText !== String(utterance.text);
            let boundaries: number[] | undefined;
            if (candidate.textCuts?.length === references.length - 1) {
                const cuts = candidate.textCuts;
                if (cuts && cuts.length === references.length - 1) boundaries = [0, ...cuts, newCharacters.length];
            } else if (!textChanged) boundaries = [0, ...references.slice(0, -1).map(({ ref }) => Number(ref.textEnd)), newCharacters.length];
            else if (candidate.textMode === "whole") throw new Error("对白 " + utteranceId + " 跨镜共用，请手动选择每个镜头的切字位置");
            if (boundaries) {
                if (boundaries.length !== references.length + 1 || boundaries.some((value, index) => index > 0 && value <= boundaries![index - 1])
                    || boundaries[0] !== 0 || boundaries.at(-1) !== newCharacters.length) {
                    throw new Error("对白 " + utteranceId + " 的切字位置无效；每个镜头都必须分到连续且非空的一段");
                }
            }
            const targetReferenceIndex = references.findIndex(({ shot: ownerShot, ref }) => String(ownerShot.id) === op.shotId && ref === priorRef);
            if (targetReferenceIndex < 0) throw new Error("对白 " + utteranceId + " 的本镜引用已变化，请刷新后重试");
            const delta = newCharacters.length - oldCharacters.length;
            const updatedRefs = references.map(({ shot: ownerShot, ref }, index) => {
                let start = Number(ref.textStart), end = Number(ref.textEnd);
                if (boundaries) { start = boundaries[index]; end = boundaries[index + 1]; }
                else if (index === targetReferenceIndex) end = start + Array.from(candidate.text).length;
                else if (index > targetReferenceIndex) { start += delta; end += delta; }
                const ownerShotId = String(ownerShot.id);
                const window = ownerShotId === op.shotId ? {
                    localStartFrame: candidate.localStartFrame,
                    localEndFrame: candidate.localEndFrame,
                } : {};
                const updated = { ...ref, ...window, textStart: start, textEnd: end };
                return { shotId: ownerShotId, ref: updated };
            });
            editedShared.set(utteranceId, { item: candidate, text: newText, refs: updatedRefs });
            continue;
        }
        if (owners.size > 1) throw new Error(`对白 ${utteranceId} 跨多个镜头引用，不能从本镜删除`);
        removedIds.add(utteranceId);
    }
    const next = utterances.filter((utterance: any) => !removedIds.has(String(utterance.id)));
    for (const [utteranceId, edit] of editedShared) {
        const record = next.find((item: any) => String(item.id) === utteranceId);
        if (!record) throw new Error(`共享对白 ${utteranceId} 不存在`);
        if (edit.item.speakerSubjectId) record.speakerSubjectId = edit.item.speakerSubjectId;
        else delete record.speakerSubjectId;
        if (edit.item.speakerName) record.speakerName = edit.item.speakerName;
        else delete record.speakerName;
        record.text = edit.text;
        if (edit.item.delivery) record.delivery = edit.item.delivery;
        else delete record.delivery;
        const orderedRefs = edit.refs.map(item => ({ ...item, order: orderedShots.findIndex((candidateShot: any) => String(candidateShot.id) === item.shotId) }))
            .sort((left, right) => left.order - right.order);
        const first = orderedRefs[0], last = orderedRefs.at(-1)!;
        record.start = { shotId: first.shotId, localFrame: first.ref.localStartFrame };
        record.end = { shotId: last.shotId, localFrame: last.ref.localEndFrame };
        for (const updated of edit.refs) {
            if (updated.shotId === op.shotId) continue;
            const ownerShot = orderedShots.find((candidateShot: any) => String(candidateShot.id) === updated.shotId);
            if (ownerShot) ownerShot.utterance_refs = clipRows(ownerShot.utterance_refs).map((ref: Record<string, any>) => String(ref.utteranceId) === utteranceId ? structuredClone(updated.ref) : ref);
        }
    }
    const duration = Number(shot.duration_frames);
    const refs: Array<Record<string, unknown>> = [];
    for (const [index, item] of op.utterances.entries()) {
        if (item.speakerSubjectId ? !subjects.has(item.speakerSubjectId) || Boolean(item.speakerName) : !String(item.speakerName || "").trim()) throw new Error(`对白 ${index + 1} 请指定已登记说话主体或填写临时说话人称呼`);
        if (item.localEndFrame <= item.localStartFrame || item.localEndFrame > duration) throw new Error(`对白 ${index + 1} 的时间窗须位于镜头时长内且起止递增`);
        const textLength = Array.from(item.text).length;
        const utteranceId = item.utteranceId || `UTT:${op.shotId}:${index + 1}`;
        if (unchangedShared.has(String(item.utteranceId))) {
            const priorRef = priorRefs.find(ref => String(ref.utteranceId) === utteranceId);
            if (priorRef) { refs.push(structuredClone(priorRef)); continue; }
        }
        const sharedRef = editedShared.get(String(item.utteranceId))?.refs.find(ref => ref.shotId === op.shotId)?.ref;
        if (sharedRef) { refs.push(structuredClone(sharedRef)); continue; }
        const existing = next.findIndex((utterance: any) => String(utterance.id) === utteranceId);
        const record: Record<string, unknown> = { id: utteranceId, ...(item.speakerSubjectId ? { speakerSubjectId: item.speakerSubjectId } : {}), ...(item.speakerName ? { speakerName: item.speakerName.trim() } : {}), text: item.text, ...(item.delivery ? { delivery: item.delivery } : {}), voiceover: Boolean(item.voiceover), start: { shotId: op.shotId, localFrame: item.localStartFrame }, end: { shotId: op.shotId, localFrame: item.localEndFrame } };
        if (existing >= 0) next[existing] = record; else next.push(record);
        refs.push({ utteranceId, role: "speaker", localStartFrame: item.localStartFrame, localEndFrame: item.localEndFrame, textStart: 0, textEnd: textLength });
    }
    if (JSON.stringify(next) === originalUtterancesJson && JSON.stringify(refs) === JSON.stringify(priorRefs)) return; // 整单都是原样重放：不动草稿，也不撤销执行授权
    source.utterances = next;
    shot.utterance_refs = refs;
    // 台词唯一真值是 shot.dialogues：原子镜头编辑器写进来的台词同步过去，
    // 否则详情面板、字幕、提示词（都按 dialogues 读）看不到这次修改。
    const speakerLabel = (item: Record<string, any>) => {
        if (String(item.speakerName || "").trim()) return String(item.speakerName).trim();
        const subject = clipRows(source.subject_registry).find(entry => String(entry.id) === String(item.speakerSubjectId || ""));
        const entityId = String(record(subject?.entityRef).id || "");
        const named = [...clipRows(source.character_registry), ...clipRows(source.scene_registry)]
            .find(entry => String(entry.id || "") === entityId);
        return String(named?.name || named?.heading || "").trim() || "旁白";
    };
    const nextDialogues = refs.flatMap(ref => {
        const item = next.find((utterance: any) => String(utterance.id) === String(ref.utteranceId));
        const text = String(item?.text || "").trim();
        return text ? [{ speaker: speakerLabel(item), text }] : [];
    });
    if (nextDialogues.length) shot.dialogues = nextDialogues;
    else delete shot.dialogues;
    refreshSource(draft.director);
}

export function patchShotInputs(draft: EpisodeProductionData, op: Op<"patch_shot_inputs">) {
    // Normally update only shotInputs; an explicit asset list also retracts unresolved legacy names.
    // 值为 null 删除该字段。用于场景重映射等无需走 Clip 分镜全量校验的输入调整。
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const shotInputs = draft.director.shotInputs as Record<string, Record<string, unknown>>;
    const knownShotIds = new Set((Array.isArray(draft.director.source.shots) ? draft.director.source.shots : [])
        .map(shot => String((shot as Record<string, unknown>).id || "")).filter(Boolean));
    for (const [shotId, fields] of Object.entries(op.patch)) {
        if (!knownShotIds.has(shotId)) throw new Error(`patch_shot_inputs: 镜头 ${shotId} 不存在于源稿`);
        const current = shotInputs[shotId] || {};
        const next: Record<string, unknown> = { ...current };
        for (const [key, value] of Object.entries(fields)) {
            if (value === null) delete next[key];
            else next[key] = value;
        }
        if (Object.hasOwn(fields, "assetIds")) {
            const shot = clipRows(draft.director.source.shots).find(row => String(row.id) === shotId);
            if (shot?.hermesReferenceTraceMode === "unresolved" && shot.hermesPropNames) {
                delete shot.hermesPropNames;
                refreshSource(draft.director);
            }
        }
        shotInputs[shotId] = next;
    }
    projectDirector(draft);
}

export function updateShotDialogue(draft: EpisodeProductionData, op: Op<"update_shot_dialogue">) {
    // 台词唯一真值 = 镜头自己的 Shot.dialogues[{speaker,text}]：按镜归属，没有
    // utterance_refs / 文字切分 / 跨镜覆盖那套约束，详情面板、字幕、音色都读这一处。
    // 老稿留在 source.utterances 的历史对白只做只读兜底，这里既不新建也不改写。
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const source = draft.director.source;
    const shots = Array.isArray(source.shots) ? source.shots.map(record) : [];
    const shotIndex = shots.findIndex(item => String(item.id) === op.shotId);
    if (shotIndex < 0) throw new Error(`镜头不存在：${op.shotId}`);
    const shot = shots[shotIndex];
    const text = op.text.trim();
    if (!text) throw new Error("台词不能为空");

    const typedSpeaker = op.speaker ? op.speaker.trim() : "";
    const dialogues = clipRows(shot.dialogues).map(row => ({ speaker: String(row.speaker ?? ""), text: String(row.text ?? "") }));
    // 定位第几句：显式 dialogueIndex → utteranceId 对应文本/引用序号 → 首句；空镜返回 -1 表示新建。
    const indexOf = (() => {
        if (op.dialogueIndex !== undefined && op.dialogueIndex < dialogues.length) return op.dialogueIndex;
        if (op.utteranceId) {
            const utterance = clipRows(source.utterances).find(item => String(item.id) === op.utteranceId);
            const utteranceText = String(utterance?.text || "").trim();
            const byText = utteranceText ? dialogues.findIndex(row => row.text.trim() === utteranceText) : -1;
            if (byText >= 0) return byText;
            const refIndex = clipRows(shot.utterance_refs).findIndex(ref => String(ref.utteranceId) === op.utteranceId);
            if (refIndex >= 0 && refIndex < dialogues.length) return refIndex;
        }
        return dialogues.length ? 0 : -1;
    })();
    const current = indexOf >= 0 ? dialogues[indexOf] : undefined;
    const currentSpeaker = String(current?.speaker || "").trim();
    const speakerChanged = Boolean(typedSpeaker) && typedSpeaker !== currentSpeaker;
    const textChanged = !current || String(current.text || "").trim() !== text;
    if (!textChanged && !speakerChanged) return; // 原样重放：不动草稿，也不撤销执行授权
    // 说话人留空沿用原句；新句才落「旁白」，与详情面板说话人输入框的占位一致。
    const nextSpeaker = typedSpeaker || currentSpeaker || "旁白";
    if (current) { current.text = text; current.speaker = nextSpeaker; }
    else dialogues.push({ speaker: nextSpeaker, text });
    shot.dialogues = dialogues;
    source.shots = shots;
    refreshSource(draft.director);
    projectDirector(draft);
}
