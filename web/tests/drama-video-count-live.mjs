// 真实验证：左侧分集视频计数与后端 clip-videos/current 真值一致。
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
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(({ url, token }) => { localStorage.setItem("backend-url", url); localStorage.setItem("backend-token", token); }, { url: cfg.url, token: cfg.token });
    const calls = [];
    await page.route("**/clip-videos/current*", async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        calls.push({ ep: route.request().url().match(/episodes\/([^/]+)\/production/)?.[1] || "", videos: (body.clipVideos || []).length });
        await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
    await page.goto("http://127.0.0.1:3001/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=episode-VamH8sPw4qM_1H3Y0zWVb-3-a2e86227&workspace=shots", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(8000);
    const text = await page.locator("body").innerText();
    const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
    // 有视频的集不该显示「视频 0/」；真没成片的第四章显示 0 是对的。
    const zeroVideoLines = lines.filter(l => /^视频\s*0\/\d+$/.test(l));
    const firstTwoDone = lines.includes("已完成 · 2分33秒") && lines.includes("已完成 · 4分04秒");
    console.log(JSON.stringify({ calls, zeroVideoLines, firstTwoDone, lines: lines.slice(30, 48), errors: errors.slice(0, 3) }, null, 2));
    if (!firstTwoDone || errors.length) process.exitCode = 1;
} finally { await browser.close(); }
