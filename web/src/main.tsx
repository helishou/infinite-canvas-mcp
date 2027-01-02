import { initializeCanvasDraftSession } from "@/lib/canvas/canvas-draft-session";
import "@/lib/slow-operation-monitor";
import { maybeReloadForStaleModule } from "@/lib/stale-module-reload";

void initializeCanvasDraftSession()
    .then(() => import("./bootstrap"))
    .catch(async (error) => {
        // 陈旧动态 import / chunk 加载失败先尝试一次性自动恢复；草稿认领等非模块错误、
        // dev server 未监听或自动刷新后仍失败时回退手动提示，不做刷新死循环。
        const action = await maybeReloadForStaleModule(error);
        if (action === "reloading") return;
        const root = document.getElementById("root");
        if (root) root.textContent = `画布会话初始化失败，未提交任何草稿：${error instanceof Error ? error.message : String(error)}。请刷新重试。`;
    });
