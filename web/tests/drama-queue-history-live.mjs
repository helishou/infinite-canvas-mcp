// 回归：作业详情要区分历史轮次与本轮，避免把旧成功读成本轮已成功。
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
    await page.goto("http://127.0.0.1:3001/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=episode-VamH8sPw4qM_1H3Y0zWVb-3-tsoon3", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.locator("[data-studio-queue-toggle]").click();
    await page.locator("[data-studio-queue-row]").first().waitFor({ timeout: 30000 });
    const row = page.locator('[data-studio-queue-row]:has-text("资产参考图")').first();
    await row.click();
    await page.locator("[data-studio-queue-try-order]").first().waitFor({ timeout: 30000 });
    const labels = await page.locator("[data-studio-queue-try-order]").allInnerTexts();
    console.log(JSON.stringify({ labels, errors: errors.slice(0, 3) }, null, 2));
    if (!labels.length || !labels.every((x) => x.startsWith("历史") || x.startsWith("本轮")) || errors.length) process.exitCode = 1;
} finally { await browser.close(); }
