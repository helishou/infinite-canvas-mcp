import type { DramaTopic } from "@basketikun/canvas-agent/drama/production-contract";

/**
 * 选题卡与步骤条的纯逻辑：选项表、多选规则、完成判定。
 * 不含 React，方便直接跑 node:test。
 */

/** 选项表与默认值的唯一真值在 canvas-agent（后端自动填写也读它）；这里只做转出。 */
import { TOPIC_OPTIONS } from "@basketikun/canvas-agent/drama/topic-options";

export { TOPIC_OPTIONS };
export { TOPIC_DEFAULTS } from "@basketikun/canvas-agent/drama/topic-options";

/** 「模型决定」不是空字符串的语义占位：时长 0 = 由模型按原文剧情决定（导演大师也是这么存）。 */
export function episodeDurationLabel(minutes: number): string {
    return minutes > 0 ? `${minutes} 分钟` : "模型决定";
}

/** 题材最多两个；再点已选中的取消。 */
export function toggleThemes(current: readonly string[], value: string): string[] {
    if (current.includes(value)) return current.filter((item) => item !== value);
    if (current.length >= 2) return [...current.slice(1), value];
    return [...current, value];
}

export function toggleValue(current: readonly string[], value: string): string[] {
    return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

/** 旧版把题材/受众存成一段文字；读的时候把它当第一个选项，避免老数据看不见。 */
export function topicFromLegacy(topic: DramaTopic): DramaTopic {
    const themes = topic.themes?.length ? topic.themes : (topic.theme ? [topic.theme] : []);
    const gender = topic.gender || (topic.audience ? topic.audience : "");
    return { ...topic, themes, gender };
}

/** 画风没选时，用它把已存在的老值补进选项，避免选中态丢失。 */
export function artStyleOptions(current: string) {
    const options: string[] = [...TOPIC_OPTIONS.artStyle];
    return current && !options.includes(current) ? [...options, current] : options;
}
