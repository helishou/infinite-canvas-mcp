import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 静态回归：缺图横幅只按资产级真值显示，不受剧目 stage 或当前 tab 门控。 */
test("缺参考图横幅不再被 assets stage 门控，且跨所有设定 tab 显示", () => {
    const file = fileURLToPath(new URL("./studio-cast-panel.tsx", import.meta.url));
    const source = readFileSync(file, "utf8");
    assert.match(source, /const hasPendingRefs = !sourcesPending && entries\.some\(e => e\.genStatus === "idle"\)/);
    assert.doesNotMatch(source, /hasPendingRefs = assetsStageActive &&/);
    assert.match(source, /const pendingBanner = hasPendingRefs \?/);
    assert.match(source, /\{pendingBanner\}/);
    const bannerAt = source.indexOf("const pendingBanner");
    const looksTabAt = source.indexOf("造型 tab：剧目级造型真值");
    assert.ok(bannerAt > 0 && looksTabAt > bannerAt, "横幅在造型 tab 内容之前渲染");
});
