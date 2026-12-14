import assert from "node:assert/strict";

const titles = ["沈昭宁", "谢临渊", "裴承安", "温清瑶", "郑太医", "慕璃", "内务府管事", "西苑侍卫长"];
export const project = "婚书未烬 · 第一季 第三次修改后的剧情版本";
export const episodeTitle = i => i ? "风雪夜归人" : "暮雪里的婚书与失踪的密令 · 夜访城南茶楼";
export function productionSource(id) {
    const name = titles[Number(id.slice(2))] ?? "配角 " + id;
    return {
        asset_plan: [{ id, kind: "character", asset_name: name }, { id: "gate", kind: "scene", asset_name: "谢府门前的石阶与长廊 · 初雪" }],
        environment_registry: [{ id: "gate", name: "谢府门前的石阶与长廊 · 初雪" }],
        character_registry: [{ id, name, description: "玄色斗篷下是银线暗纹，袖口沾了雪。", role: "主角" }],
        subject_registry: [{ id: "person", pictureBindings: [{ assetId: id }] }, { id: "place", pictureBindings: [{ assetId: "gate" }] }],
        shots: [{ id: "S1", visual: "雪院门前，回首望向远方。", duration_frames: 48, subject_usages: [{ subjectId: "person" }, { subjectId: "place" }] }],
        segments: [{ id: "SEG1", summary: "雪院退婚", shot_ids: ["S1"] }],
    };
}
export function nodes(id) {
    return id !== "ep5" ? [] : [{
        id: "C1", type: "character", metadata: {
            characterName: titles[5], characterAssetId: id,
            characterImages: [{ storageKey: "image:base" }, { storageKey: "image:look", outfit: "雪夜斗篷" }],
        },
    }];
}

// node tests/studio-refresh.mjs --layout [--dark]; SNAP=/path saves captures.
// The fixture mounts Studio itself. Test the shortest viewport again with 65px reserved for app navigation.
export async function checkLayout(page, theme) {
    page.setDefaultTimeout(8_000);
    const button = name => page.getByRole("button", { name, exact: true });
    const cast = page.locator("[data-studio-cast]");
    const detail = page.locator("[data-studio-cast-detail]");
    const back = detail.locator("[data-studio-cast-back]");
    for (const [width, height] of [[390, 844], [320, 568], [768, 1024], [1366, 768], [320, 503]]) {
        const phone = width < 768;
        const label = theme + width + "x" + height;
        const use = locator => phone ? locator.tap() : locator.click();
        await page.setViewportSize({ width, height });
        const capture = async state => {
            const issues = await page.evaluate(() => {
                const issues = [];
                const nodes = document.querySelectorAll("[data-drama-studio], [data-studio-assets], [data-studio-header], [data-studio-cast], [data-studio-cast-detail], [data-studio-look-detail], [data-audit-root], [data-audit-content], [data-studio-queue-bar], [data-asset-toolbar], [data-asset-cover]");
                for (const el of nodes) {
                    const box = el.getBoundingClientRect();
                    if (!box.width || getComputedStyle(el).visibility === "hidden") continue;
                    if (box.left < -1 || box.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1) issues.push(el.outerHTML.slice(0, 110));
                }
                const toggle = document.querySelector("[data-studio-queue-toggle]").getBoundingClientRect();
                if (toggle.right > innerWidth - 102 || toggle.bottom > innerHeight) issues.push("queue under director");
                for (const el of document.querySelectorAll("[data-studio-header] button, [data-studio-header] select, [data-studio-assets] > div:first-child button, [data-studio-queue-toggle]")) {
                    const { x, y, width, height } = el.getBoundingClientRect();
                    if (!width || getComputedStyle(el).visibility === "hidden") continue;
                    if (innerWidth < 768 && (width < 36 || height < 36)) issues.push("small " + el.outerHTML.slice(0, 85));
                    if (!el.contains(document.elementFromPoint(x + width / 2, y + height / 2))) issues.push("covered " + el.outerHTML.slice(0, 85));
                }
                return issues;
            });
            if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP + "/" + label + "-" + state + ".png", animations: "disabled" });
            assert.deepEqual(issues, [], label + " " + state);
        };
        if (phone && await back.isVisible()) await use(back);
        await use(button("资产库"));
        await cast.locator("[data-asset-cover]").first().waitFor();
        const card = cast.locator("[data-studio-cast-card]").first();
        const cardBox = await card.boundingBox();
        const queue = page.locator("[data-studio-queue-toggle]");
        const queueY = (await page.locator("[data-studio-queue-bar]").boundingBox()).y;
        assert.ok(cardBox.width >= 140 && cardBox.y + cardBox.height <= queueY, label + " first card " + JSON.stringify(cardBox) + " vs " + queueY);
        console.log(label, "first card (x,y,w,h)", Object.values(cardBox).map(Math.round));
        await capture("cast");
        await use(queue);
        await page.locator("[data-studio-queue-panel]").waitFor();
        await capture("queue");
        await use(queue);
        if (phone) {
            const controls = page.locator('[aria-controls="studio-controls"]');
            await use(controls);
            await page.locator("[data-studio-more-actions]").waitFor();
            await capture("controls");
            await use(controls);
            const tools = page.locator("[data-asset-tools-toggle]");
            await use(tools);
            await page.locator("[data-asset-toolbar-create]").waitFor();
            await capture("tools");
            await use(tools);
        }
        await use(cast.getByRole("button", { name: /^失败/ }));
        await cast.getByText("没有符合筛选的设定").waitFor();
        await use(cast.getByRole("button", { name: /^全部/ }));
        await use(cast.getByText(titles[1], { exact: true }).first());
        const input = detail.locator('[aria-label="名称"]');
        await input.waitFor();
        assert.equal(await input.inputValue(), titles[1]);
        if (phone) assert.equal((await detail.boundingBox()).width, width);
        await capture("edit");
        if (phone) {
            await input.fill("编辑中");
            await use(back);
            await use(cast.getByText(titles[1], { exact: true }).first());
            assert.equal(await input.inputValue(), "编辑中");
            await use(back);
        }
        await use(cast.getByRole("tab", { name: /^造型/ }));
        await use(cast.locator("[data-studio-look-card]").first().getByText("编辑", { exact: true }));
        await cast.locator("[data-studio-look-form]").first().waitFor();
        await capture("look");
        if (phone) await use(cast.locator("[data-studio-look-back]"));
        await use(cast.getByRole("tab", { name: /^角色/ }));
        if (!phone) {
            // The hidden Looks tab stays mounted for counts. Its editor must not obscure the active tab after resize.
            await page.setViewportSize({ width: 320, height: 568 });
            if (await back.isVisible()) await back.tap();
            await button("版本记录与对比").waitFor();
            await page.setViewportSize({ width, height });
        }
        await use(button("版本记录与对比"));
        await button("回滚").first().waitFor();
        const first = page.getByRole("combobox", { name: "对比版本一" });
        const second = page.getByRole("combobox", { name: "对比版本二" });
        assert.equal((await first.boundingBox()).y, (await second.boundingBox()).y, label + " comparison alignment");
        await capture("versions");
        await use(button("按集核查"));
        await page.locator("[data-audit-segment]").waitFor();
        await capture("audit");
        if (phone) await page.getByRole("combobox", { name: "选择核查的集" }).selectOption("ep1");
        else await use(page.locator("[data-audit-episode]").nth(1));
        await page.locator("[data-audit-content]").getByText(titles[1], { exact: true }).first().waitFor();
        await use(page.locator("[data-audit-segment] summary"));
        await capture("shots");
        await use(page.locator("[data-audit-shot-assets] button").first());
        await input.waitFor();
        assert.equal(await input.inputValue(), titles[1]);
        if (phone) await use(back);
        // Re-enter on a second episode to catch stale initialSub and repeated focus after returning.
        await use(button("按集核查"));
        await page.locator("[data-audit-segment]").waitFor();
        if (phone) await page.getByRole("combobox", { name: "选择核查的集" }).selectOption("ep0");
        else await use(page.locator("[data-audit-episode]").first());
        await use(page.locator("[data-audit-open-cast]").first());
        await input.waitFor();
        assert.equal(await input.inputValue(), titles[0]);
        if (phone) await use(back);
    }
}
