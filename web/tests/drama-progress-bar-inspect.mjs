import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
const rootCfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".infinite-canvas-root.json"), "utf8"));
const dataDir = rootCfg.dataDir || path.join(os.homedir(), ".infinite-canvas");
const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "backend.json"), "utf8"));
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.addInitScript(({ url, token }) => { localStorage.setItem("backend-url", url); localStorage.setItem("backend-token", token); }, { url: cfg.url, token: cfg.token });
    await page.goto("http://127.0.0.1:3001/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=episode-VamH8sPw4qM_1H3Y0zWVb-1-fce01d6d&workspace=shots", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(6000);
    const rows = await page.evaluate(() => [...document.querySelectorAll("div")]
        .filter(d => /^(提示词|视频)\s*\d+\/\d+$/.test((d.textContent || "").trim()) && d.children.length >= 2)
        .map(d => ({ text: (d.textContent || "").trim(), html: d.outerHTML.slice(0, 900) })));
    console.log(JSON.stringify(rows.slice(0, 4), null, 2));
} finally { await browser.close(); }
