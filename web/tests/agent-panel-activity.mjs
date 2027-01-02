import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The real Director with its production reset and a simulated Agent transport.
const cacheDir = mkdtempSync(path.join(tmpdir(), "director-activity-vite-"));
let server, browser;
try {
    server = await createServer({ root: path.resolve(import.meta.dirname, ".."), cacheDir,
        server: { host: "127.0.0.1", port: 0, hmr: false }, optimizeDeps: { entries: ["tests/agent-hermes-timeout.html"] },
    });
    await server.listen();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CANVAS_TEST_BROWSER });
    const errors = [];
    for (const [width, panelWidth, english] of [[390, 360, false], [1200, 760, true], [320, 360, true]]) {
        const page = await browser.newPage({ viewport: { width, height: 800 } });
        page.on("pageerror", error => errors.push(error.message));
        const dialog = page.locator("#canvas-director-dialog");
        const composer = dialog.getByRole("textbox");
        await page.addInitScript(w => localStorage.setItem("agent-panel-width", String(w)), panelWidth);
        await page.goto(origin + "/tests/agent-hermes-timeout.html");
        await composer.waitFor();
        await page.waitForFunction(() => !window.__hermesTest.state().loading && document.querySelector('[contenteditable="true"]'));
        if (english) await page.evaluate(() => window.__hermesTest.englishLight());
        const seed = (name) => page.evaluate(async (raw) => {
            const { useAgentStore } = await import("/src/stores/use-agent-store.ts");
            useAgentStore.setState({
                messages: [
                    { id: "user", role: "user", text: "帮我核对这五项剧目设置。" },
                    { id: "reply", role: "assistant", text: "我在逐项核对剧目设置。展开工具记录，可以查看每一项的处理结果。" },
                    ...Array.from({ length: 5 }, (_, i) => ({
                        id: "call-" + i, role: "tool", title: "调用工具：" + raw, text: "",
                        detail: { kind: "tool", status: i < 3 ? "completed" : i === 3 ? "failed" : "inProgress" },
                    })),
                ], tokenUsage: { input: 107478, cached: 96843, output: 525 },
            });
        }, name);
        const raw = "drama_set_active_project";
        await seed(raw);
        const group = dialog.locator("details").filter({ has: page.locator("summary").filter({ hasText: "3/5" }) }).first();
        const summary = group.locator(":scope > summary");
        await summary.waitFor();
        assert.equal(await group.evaluate(el => el.open), false);
        assert.match(await summary.innerText(), english ? /Switch active project/ : /切换当前剧目/);
        assert.match(await summary.innerText(), english ? /1 failed/ : /1 项失败/);
        const rowLayout = () => summary.evaluate(el => {
            const [icon, title, , count, chevron] = [...el.firstElementChild.children].map(node => node.getBoundingClientRect());
            return {
                ok: [title, count, chevron].every(rect => Math.abs((rect.top + rect.bottom - icon.top - icon.bottom) / 2) < 2) &&
                    icon.right < title.left && title.right + 4 <= count.left && count.right + 4 <= chevron.left,
                height: el.getBoundingClientRect().height,
            };
        });
        const layout = await rowLayout();
        if (process.env.CANVAS_TEST_ARTIFACTS) await dialog.screenshot({ path: path.join(process.env.CANVAS_TEST_ARTIFACTS, `director-${width}.png`) });
        assert.ok(layout.ok && layout.height <= 36, "activity title, count and disclosure stay in one compact row");
        await summary.focus(); await page.keyboard.press("Enter");
        const firstCall = group.locator("details").first();
        await firstCall.locator(":scope > summary").click();
        await firstCall.getByText(raw, { exact: true }).waitFor();
        await summary.focus(); await page.keyboard.press("Space");
        assert.equal(await group.evaluate(el => el.open), false);
        await seed("unknown_" + "extension_".repeat(16) + "name");
        assert.ok((await rowLayout()).ok, "even an unknown long tool must not push the count or disclosure out of view");
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        const usage = dialog.locator("details").filter({ has: page.locator("summary").filter({ hasText: english ? "Last call usage" : "上次调用用量" }) });
        assert.equal(await usage.evaluate(el => el.open), false);
        await usage.locator("summary").click();
        await usage.getByText("107,478").waitFor();
        await usage.getByText("96,843").waitFor();
        await usage.getByText("525", { exact: true }).waitFor();
        await usage.locator("summary").click();
        const tabBounds = await dialog.getByRole("tab").evaluateAll(tabs => tabs.map(tab => {
            const label = [...tab.children].find(child => child.classList.contains("truncate"));
            const r = tab.getBoundingClientRect();
            return { label: label.getBoundingClientRect().width, left: r.left, right: r.right };
        }));
        assert.equal(tabBounds.length, 4);
        assert.ok(tabBounds.every((r, i) => r.label > 0 && (!i || tabBounds[i - 1].right <= r.left)), "four visible labeled tabs with no overlap");
        const editorBounds = await composer.boundingBox();
        const dialogBounds = await dialog.boundingBox();
        assert.ok(Math.abs(dialogBounds.width - Math.min(panelWidth, width - 24)) < 2, "actual panel width matches the scenario");
        assert.ok(editorBounds.height <= 50, "empty composer leaves room for conversation");
        assert.ok(dialogBounds.y + dialogBounds.height - editorBounds.y - editorBounds.height < 78, "no blank launcher-sized footer");
        await composer.fill("first line"); await composer.press("Shift+Enter"); await composer.press("b");
        assert.deepEqual(await page.evaluate(() => window.__hermesTest.submissions), []);
        await composer.press("Enter");
        await dialog.getByRole("button", { name: english ? "Stop" : "停止", exact: true }).click();
        await page.waitForFunction(() => window.__hermesTest.state().interruptPending);
        await page.evaluate(() => window.__hermesTest.finishInterrupt(200));
        console.log("PASS Director layout, disclosure, raw ID, usage, labeled tabs, composer and Stop:", {width, panelWidth, english, height: layout.height});
        await page.close();
    }
    assert.deepEqual(errors, []);
} finally {
    await browser?.close();
    await server?.close();
    rmSync(cacheDir, { recursive: true, force: true });
}
