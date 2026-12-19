import type { ChapterScenePlan } from "@basketikun/canvas-agent/drama/chapter-storyboard";

type Row = {
    seconds: number;
    action: string;
    prompt: string;
    dialogues: Array<{ speaker: string; text: string }>;
};

/** 只识别 HTML 导入器保留的显式四列表。多表、断行、缺号或时码矛盾时整表放弃。 */
export function readTimedStoryboard(source: string): Row[] | undefined {
    const rows: Row[] = [];
    let inTable = false;
    let end = 0;
    for (const line of source.split(/\r?\n/)) {
        const raw = line.trim();
        if (!raw) continue;
        if (!raw.startsWith("|")) {
            inTable = false;
            continue;
        }
        if (!raw.endsWith("|")) return;
        const cells = raw.slice(1, -1).split("|").map(cell => cell.trim());
        const [stamp, action, speech, prompt] = cells;
        if (!inTable) {
            if (rows.length || cells.length !== 4 || !/^镜号\s*\/\s*时长$/.test(stamp)
                || !/画面|动作/.test(action) || !/^(台词|对白)(与音效)?$/.test(speech) || !/提示词/.test(prompt)) return;
            inTable = true;
            continue;
        }
        if (cells.length === 1 && /^第[一二三四五六七八九十\d]+幕/.test(stamp)) continue;
        if (cells.length !== 4 || !action || !prompt) return;
        // 镜号和起始时码在 HTML 转表后可能紧邻，如 0100:00–00:04 (4s)。
        const time = /^(\d+)\s*(\d{2}):([0-5]\d)\s*[-–—]\s*(\d{2}):([0-5]\d)\s*\((\d{1,2})s\)$/.exec(stamp);
        if (!time) return;
        const [, number, sm, ss, em, es, seconds] = time.map(Number);
        if (number !== rows.length + 1 || sm * 60 + ss !== end || seconds < 1 || seconds > 15) return;
        end = em * 60 + es;
        if (seconds !== end - (sm * 60 + ss)) return;

        // 不从画面、指令或音效猜测对白。只接受逐句标明说话人的引号文本。
        const dialogues: Row["dialogues"] = [];
        let rest = speech;
        while (rest && !/^音效[：:]/.test(rest)) {
            const pair = /^([^\s：“”":]{1,32})[：:]\s*(?:“([^“”]+)”|"([^"]+)")/.exec(rest);
            if (!pair) return;
            const text = pair[2] ?? pair[3];
            if (!text.trim()) return;
            dialogues.push({ speaker: pair[1], text });
            rest = rest.slice(pair[0].length).trimStart();
        }
        if (/[“”"]/.test(rest)) return;
        rows.push({ seconds, action, prompt, dialogues });
    }
    return rows.length ? rows : undefined;
}

/** 全量按序比对。无镜号的旧回包，必须逐镜有唯一、完全相同的动作或提示词。 */
export function alignTimedStoryboard(scenes: ChapterScenePlan[], rows: Row[]): ChapterScenePlan[] | undefined {
    const beats = scenes.flatMap(scene => scene.beats);
    if (!rows.length || beats.length !== rows.length) return;
    const numbered = beats.some(beat => beat.sourceShotNumber !== undefined);
    const positions = new Map<string, number>();
    rows.forEach((row, i) => {
        for (const key of new Set([row.action, row.prompt])) positions.set(key, positions.has(key) ? -1 : i);
    });
    for (const [i, beat] of beats.entries()) {
        if (numbered && beat.sourceShotNumber !== i + 1) return;
        const matches = [beat.action, beat.visual, beat.videoPrompt]
            .map(text => positions.get(text?.trim() ?? ""))
            .filter(index => index !== undefined && index !== -1);
        if ((!numbered && !matches.length) || matches.some(index => index !== i)) return;
        if (beat.dialogue && !rows[i].dialogues.some(line =>
            line.text === beat.dialogue && (!beat.speaker || line.speaker === beat.speaker))) return;
    }

    let index = 0;
    return scenes.map(scene => ({
        ...scene,
        beats: scene.beats.map(beat => {
            const { seconds, dialogues } = rows[index++];
            return { ...beat, seconds, speaker: dialogues[0]?.speaker, dialogue: dialogues[0]?.text, timedSource: { seconds, dialogues } };
        }),
    }));
}
