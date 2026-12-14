import assert from "node:assert/strict";
import test from "node:test";
import { inferReferenceMediaType, normalizeReferenceRole, referenceSlotKey, stableReferenceId } from "@basketikun/canvas-agent/reference-contract";
import { reverseSyncPromptEdit, type PromptSourceMap } from "./prompt-reverse-sync.js";

/**
 * 隐含不变量属性测试：共享资产槽位身份 + 提示词反向同步。
 * 沿用仓库现有 rng + node:test 风格；随机输入来自固定种子，失败可复现。
 */
function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const pick = <T,>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)];

const MEDIA = ["image:a.png", "video:b.mp4", "audio:c.wav", "https://x/y.jpg", "image:中文图.webp", " ", ""];
const TYPES = [undefined, "image", "video", "audio", "TEXT", "video/mp4", "audio/x-wav"];
const ROLES = [undefined, "identity", "character", "scene", "storyboard", "bogus"];
const MEDIA_TYPES = ["image", "video", "audio"] as const;

// 不变量 1：referenceSlotKey 是纯函数——同一媒体身份的键与 role/subjectId/id/groupId 无关。
// 这是「同图多角色只占一个 Picture 槽位」铁律的可执行表述：键里只含媒体类型与媒体身份。
test("PROPERTY: referenceSlotKey 只由媒体身份决定，与绑定身份无关", () => {
    const r = rng(0x5eed01);
    for (let iter = 0; iter < 4000; iter += 1) {
        const base = { storageKey: pick(r, MEDIA), type: pick(r, TYPES) };
        const keyA = referenceSlotKey(base);
        const keyB = referenceSlotKey({
            ...base,
            role: pick(r, ROLES),
            subjectId: `subject-${iter}`,
            groupId: `group-${iter}`,
            id: `binding-${iter}`,
            assetId: `asset-${iter}`,
            outfitId: `outfit-${iter}`,
        });
        assert.equal(keyA, keyB, `绑定身份改变却换槽位键（iter=${iter}）`);
        if (keyA !== undefined) {
            assert.equal(keyA.split("\u0000")[0], inferReferenceMediaType(base), `槽位键媒体类型与推断不一致（iter=${iter}）`);
        }
    }
});

// 不变量 2：无媒体身份的绑定不占槽位（键为 undefined），否则会凭空多出 Picture 槽位。
test("PROPERTY: 无 storageKey/url 的绑定不产生槽位键", () => {
    const r = rng(0x5eed02);
    for (let iter = 0; iter < 2000; iter += 1) {
        const value = { storageKey: pick(r, ["", " ", "  "]), url: pick(r, ["", " "]), type: pick(r, TYPES) };
        const key = referenceSlotKey(value);
        assert.equal(key, undefined, `空白媒体身份产生了槽位键 ${JSON.stringify(key)}（iter=${iter}）`);
    }
});

// 不变量 3：normalizeReferenceRole 幂等，且把身份别名折叠到 character_identity。
test("PROPERTY: normalizeReferenceRole 幂等且折叠身份别名", () => {
    const r = rng(0x5eed03);
    for (let iter = 0; iter < 2000; iter += 1) {
        const value = pick(r, ROLES);
        const once = normalizeReferenceRole(value, "other");
        const twice = normalizeReferenceRole(once, "other");
        assert.equal(twice, once, `角色归一化不幂等（iter=${iter}, ${value}）`);
        if (value === "identity" || value === "character") assert.equal(once, "character_identity");
    }
});

// 不变量 4：stableReferenceId 确定性、带正确前缀、同输入同结果。
test("PROPERTY: stableReferenceId 确定性与前缀", () => {
    const r = rng(0x5eed04);
    for (let iter = 0; iter < 3000; iter += 1) {
        const prefix = pick(r, ["asset", "binding"] as const);
        const value = `v${Math.floor(r() * 1000)}`;
        const index = Math.floor(r() * 5);
        const id = stableReferenceId(prefix, value, index);
        assert.equal(id, stableReferenceId(prefix, value, index), `ID 不确定（iter=${iter}）`);
        assert.ok(id.startsWith(`${prefix}-`), `ID 缺前缀（iter=${iter}）`);
    }
});

// 不变量 5：反向同步的恒等性——未修改则不改任何字段。
test("PROPERTY: reverseSyncPromptEdit 未修改时恒等", () => {
    const r = rng(0x5eed05);
    const emptyMap: PromptSourceMap = { version: 1, offsetUnit: "utf16", segmentId: "s", sourceHash: "h", promptHash: "p", entries: [] };
    for (let iter = 0; iter < 2000; iter += 1) {
        const baseline = `shot ${iter} `.repeat(3) + `camera ${iter}`;
        assert.deepEqual(reverseSyncPromptEdit(baseline, baseline, emptyMap), { changed: false });
    }
});

// 不变量 6：编辑落在两个互相重叠的 source span 上必须被拒绝，绝不猜测回写到其中一个字段。
// 这是「人工修改无法唯一定位就保留画布 Prompt」铁律的可执行表述。
test("PROPERTY: 重叠 span 的歧义编辑被拒绝", () => {
    const r = rng(0x5eed06);
    for (let iter = 0; iter < 2000; iter += 1) {
        const prefix = "XX", suffix = "YY", original = "ORIGINAL", editedText = "EDIT!";
        const baseline = prefix + original + suffix;
        const edited = prefix + editedText + suffix;
        const start = prefix.length, end = start + original.length;
        // 两条 entry 都通过 filter（sourceText 与两段切片各自相等），且都覆盖编辑区间 [start,end)。
        const map: PromptSourceMap = {
            version: 1, offsetUnit: "utf16", segmentId: "s", sourceHash: "h", promptHash: "p",
            entries: [
                { start, end, sourceKind: "shot", sourceId: "shot-1", field: "visual", sourceText: original, sourceValue: original, sourceStart: 0, sourceEnd: original.length },
                { start: 0, end: baseline.length, sourceKind: "shot", sourceId: "shot-2", field: "action", sourceText: baseline, sourceValue: baseline, sourceStart: 0, sourceEnd: baseline.length },
            ],
        };
        assert.throws(
            () => reverseSyncPromptEdit(baseline, edited, map),
            (err: { code?: string }) => err.code === "PROMPT_REVERSE_SYNC_AMBIGUOUS",
            `重叠 span 未被判歧义（iter=${iter}）`,
        );
    }
});

// 不变量 7：唯一命中单个 span 时，result.value 等于 sourceValue 中该片段被替换后的文本。
test("PROPERTY: 唯一定位时反向同步值精确替换", () => {
    const r = rng(0x5eed07);
    for (let iter = 0; iter < 2000; iter += 1) {
        const prefix = `p${iter}-`, suffix = `-s${iter}`, original = "ORIGINAL", editedText = `E${iter}!`;
        const baseline = prefix + original + suffix;
        const edited = prefix + editedText + suffix;
        const start = prefix.length, end = start + original.length;
        const sourceValue = `ABCDE${original}XYZ`;
        const map: PromptSourceMap = {
            version: 1, offsetUnit: "utf16", segmentId: "s", sourceHash: "h", promptHash: "p",
            entries: [{ start, end, sourceKind: "shot", sourceId: "shot-1", field: "visual", sourceText: original, sourceValue, sourceStart: 5, sourceEnd: 5 + original.length }],
        };
        const result = reverseSyncPromptEdit(baseline, edited, map);
        assert.equal(result.changed, true);
        if (result.changed) {
            assert.equal(result.value, `ABCDE${editedText}XYZ`, `反向同步拼接错误（iter=${iter}）`);
        }
    }
});
