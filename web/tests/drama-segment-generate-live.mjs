// 回归：段卡「生成」应直接提交视频任务，而不是只打开画布浮层。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
const root = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".infinite-canvas-root.json"), "utf8"));
const dataDir = root.dataDir || path.join(os.homedir(), ".infinite-canvas");
const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "backend.json"), "utf8"));
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(({ url, token }) => { localStorage.setItem("backend-url", url); localStorage.setItem("backend-token", token); }, { url: cfg.url, token: cfg.token });
    let submitted = null;
    await page.route("**/canvas/generation*", async (route) => {
        if (route.request().method() === "POST") {
            submitted = JSON.parse(route.request().postData() || "{}");
            return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, task: { id: "test-task" } }) });
        }
        return route.continue();
    });
    await page.goto("http://127.0.0.1:3001/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=episode-VamH8sPw4qM_1H3Y0zWVb-3-tsoon3&workspace=shots", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3000);
    await page.locator("[data-studio-segment-generate]").first().waitFor({ timeout: 30000 });
    await page.locator("[data-studio-segment-generate]:not([disabled])").first().click();
    await page.waitForTimeout(1500);
    const overlay = await page.locator("[data-workbench-canvas],[data-canvas-host]").count();
    console.log(JSON.stringify({ submitted, overlay, errors: errors.slice(0, 3) }, null, 2));
    if (!submitted || submitted.operation !== "h3-run" || submitted.mode !== "video" || overlay > 0 || errors.length) process.exitCode = 1;
} finally { await browser.close(); }
