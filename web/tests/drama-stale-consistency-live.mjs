// 真实验证：切换当前集时，左侧各集的「已修改/已完成」文案不应变化。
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
    async function read(currentEp) {
        await page.goto(`http://127.0.0.1:3001/drama-studio?dramaId=VamH8sPw4qM_1H3Y0zWVb&episodeId=${currentEp}&workspace=shots`, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(6000);
        const lines = (await page.locator("body").innerText()).split("\n").map(l => l.trim()).filter(Boolean);
        const out = {};
        for (let i = 0; i < lines.length; i++) {
            if (/^第[一二三四五]章$/.test(lines[i]) && lines[i + 1]) out[lines[i]] = lines[i + 1];
        }
        return out;
    }
    const a = await read("episode-VamH8sPw4qM_1H3Y0zWVb-3-a2e86227");
    const b = await read("episode-VamH8sPw4qM_1H3Y0zWVb-2-eae762cb");
    // 当前集自己那行是详情头（N 镜 · 时长），本来就和列表态不同，排除后比较其余集。
    const changed = Object.keys(a).filter(k => k !== "第三章" && k !== "第二章" && a[k] !== b[k])
        .map(k => ({ ep: k, a: a[k], b: b[k] }));
    console.log(JSON.stringify({ current3: a, current2: b, changed, stable: ["第一章", "第四章", "第五章"].every(k => a[k] === b[k]) }, null, 2));
    if (changed.length) process.exitCode = 1;
} finally { await browser.close(); }
