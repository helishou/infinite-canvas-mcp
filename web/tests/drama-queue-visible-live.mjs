// 诊断：点击改编后队列行是否可见。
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
    await page.addInitScript(({ url, token }) => { localStorage.setItem("backend-url", url); localStorage.setItem("backend-token", token); }, { url: cfg.url, token: cfg.token });
    await page.goto("http://127.0.0.1:3001/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=episode-VamH8sPw4qM_1H3Y0zWVb-1-y859n5", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.locator("[data-studio-queue-toggle]").click();
    await page.locator("[data-studio-queue-list]").waitFor({ timeout: 30000 });
    await page.waitForTimeout(5000);
    const rows = await page.locator("[data-studio-queue-row]").allInnerTexts();
    console.log(JSON.stringify({ rows, count: rows.length }, null, 2));
} finally { await browser.close(); }
