export function splitTargets(numbers: Record<string, number>, text: string) {
    const cuts = text.split(",").map(value => value.trim());
    if (!cuts.length || cuts.some(value => !/^\d+$/.test(value))) throw new Error("请输入用英文逗号分隔的剧情段编号");
    const ids = new Map(Object.entries(numbers).map(([id, no]) => [no, id]));
    if (ids.size !== Object.keys(numbers).length) throw new Error("正式分段编号存在冲突，请刷新后重试");
    const ordinals = cuts.map(Number);
    if (ordinals.some((no,i) => !Number.isSafeInteger(no) || no < 1 || no >= ids.size || !ids.has(no) || (i > 0 && no <= ordinals[i-1]))) throw new Error("切点须按从小到大排列，且不能是最后一段");
    return ordinals.map(no => ids.get(no)!);
}
