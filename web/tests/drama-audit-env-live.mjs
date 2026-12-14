// 回归验收：按集核查必须显示本集已登记的环境资产，即使拆镜没有把场景实体绑定到镜头。
// 用法：node web/tests/drama-audit-env-live.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const root = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".infinite-canvas-root.json"), "utf8"));
const dataDir = root.dataDir || path.join(os.homedir(), ".infinite-canvas");
const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "backend.json"), "utf8"));
const base = process.env.CANVAS_TEST_URL || "http://127.0.0.1:3001";
const dramaId = "VamH8sPw4qM_1H3Y0zWVb";
const epId = "episode-VamH8sPw4qM_1H3Y0zWVb-3-tsoon3";

const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.stack || error.message));
    await page.addInitScript(({ url, token }) => {
        localStorage.setItem("backend-url", url);
        localStorage.setItem("backend-token", token);
    }, { url: cfg.url, token: cfg.token });
    await page.goto(`${base}/drama-studio?dramaId=${dramaId}&episodeId=${epId}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.getByText("项目资产", { exact: true }).first().click();
    await page.getByRole("button", { name: "按集核查" }).click();
    await page.locator("[data-audit-root]").waitFor({ timeout: 30000 });
    await page.locator("[data-audit-assets], [data-audit-unassigned-assets]").first().waitFor({ timeout: 30000 }).catch(() => undefined);
    const filters = await page.locator('[role="group"][aria-label="资产类型"] button').allInnerTexts();
    const unassigned = (await page.locator("[data-audit-unassigned-assets]").allInnerTexts()).join("\n");
    console.log(JSON.stringify({ filters, unassigned: unassigned.slice(0, 400), errors: errors.slice(0, 3) }, null, 2));
    const sceneFilter = filters.find(text => text.includes("环境")) || "";
    const sceneCount = Number(sceneFilter.replace(/\D/g, "")) || 0;
    if (sceneCount <= 0 || errors.length) process.exitCode = 1;
} finally {
    await browser.close();
}
