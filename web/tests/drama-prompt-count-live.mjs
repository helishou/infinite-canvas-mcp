// 真实验证：制作台左侧分集列表「提示词 N/M」分子来自画布 Clip 真值。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
const rootCfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".infinite-canvas-root.json"), "utf8"));
const dataDir = rootCfg.dataDir || path.join(os.homedir(), ".infinite-canvas");
const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, "backend.json"), "utf8"));
const origin = process.env.STUDIO_ORIGIN || "http://127.0.0.1:3001";
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(({ url, token }) => { localStorage.setItem("backend-url", url); localStorage.setItem("backend-token", token); }, { url: cfg.url, token: cfg.token });
    const apiCalls = [];
    await page.route("**/clip-videos/current*", async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        apiCalls.push({ episode: route.request().url().match(/episodes\/([^/]+)\/production/)?.[1]?.slice(-8), promptReady: body.promptReady });
        await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
    await page.goto(`${origin}/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=episode-VamH8sPw4qM_1H3Y0zWVb-2-eae762cb&workspace=shots`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(6000);
    const listText = await page.locator("body").innerText();
    const promptLines = listText.split("\n").filter((l) => /提示词\s*\d+\/\d+/.test(l)).slice(0, 8);
    console.log(JSON.stringify({ origin, apiCalls, promptLines, errors: errors.slice(0, 3) }, null, 2));
    const zeroLines = promptLines.filter((l) => /提示词\s*0\//.test(l));
    if (zeroLines.length || !apiCalls.some((c) => typeof c.promptReady === "number" && c.promptReady > 0)) process.exitCode = 1;
} finally { await browser.close(); }
