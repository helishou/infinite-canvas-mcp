import { z } from "zod";

// 逐字稿按原文顺序提供。保留原有的章节映射，只在本次改编中选取实际讲述的章节。
const nonempty = z.string().trim().min(1);
const storyboard = z.object({
    chapterId: nonempty,
    synopsis: nonempty,
    demand: nonempty,
    scenes: z.array(z.object({
        sceneName: nonempty,
        environmentId: z.string().optional(),
        beats: z.array(z.object({
            title: nonempty, action: nonempty, camera: nonempty, shotSize: nonempty,
            seconds: z.number().int().min(4).max(15),
            speaker: nonempty, dialogue: nonempty,
            character_ids: z.array(nonempty), prop_ids: z.array(nonempty),
            videoPrompt: nonempty,
        }).strict()).min(1),
    }).strict()).min(1),
}).strict();

export function readAuthoredStoryboard(value: unknown, chapters: { id: string; body: string }[]) {
    const board = storyboard.parse(value);
    const source = chapters.find(chapter => chapter.id === board.chapterId)?.body;
    if (!source) throw new Error("逐字分镜未对应本集已绑定的原文章节");
    let cursor = 0;
    for (const scene of board.scenes) {
        for (const beat of scene.beats) {
            const start = source.indexOf(beat.dialogue, cursor);
            if (start < 0) throw new Error(`台词未按原文顺序逐字对应：${beat.title}`);
            cursor = start + beat.dialogue.length;
        }
    }
    // 只核对有明确引语标记的对白，正文里的引号也可能是术语。
    const spoken = board.scenes.flatMap(scene => scene.beats.map(beat => beat.dialogue)).join("");
    let offset = 0;
    for (const match of source.matchAll(/(?:[：:]|说)“([^”]+)”/gu)) {
        const start = spoken.indexOf(match[1], offset);
        if (start < 0) throw new Error(`分镜漏掉原文台词：${match[1].slice(0, 36)}`);
        offset = start + match[1].length;
    }
    return { board, source };
}
