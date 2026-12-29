import { initializeCanvasDraftSession } from "@/lib/canvas/canvas-draft-session";
import "@/lib/slow-operation-monitor";

const RELOAD_FLAG = "canvas-bootstrap-reload-once";

// 仅识别陈旧模块/预构建 chunk 加载失败：大合并、工作区依赖重建或 Vite 重新预构建时，
// 打开中的标签页在途动态 import 会拿到失效的 ?t=/?v= URL 而瞬时失败，刷新即可恢复。
// 草稿认领失败（如复制标签页的排他会话冲突）不属于此类，仍走原手动提示，不自动重载。
function isStaleModuleLoadError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /dynamically imported module|Importing a module script failed|Loading(?: CSS)? chunk [^\s]+ failed|error loading chunk/i.test(message);
}

void initializeCanvasDraftSession()
    .then(() => import("./bootstrap"))
    .then(() => {
        // 启动成功后清掉一次性重载标记，让未来再次发生时仍能自动恢复一次。
        try { sessionStorage.removeItem(RELOAD_FLAG); } catch { /* 无 storage 时忽略 */ }
    })
    .catch((error) => {
        const staleModule = isStaleModuleLoadError(error);
        let alreadyReloaded = false;
        try { alreadyReloaded = sessionStorage.getItem(RELOAD_FLAG) === "1"; } catch { /* 无 storage 时忽略 */ }
        if (staleModule && !alreadyReloaded) {
            try { sessionStorage.setItem(RELOAD_FLAG, "1"); } catch { /* 无 storage 时忽略 */ }
            window.location.reload();
            return;
        }
        // 已自动重载一次仍失败、或属于草稿认领等非模块错误：清标记并保留原手动提示，避免重载死循环。
        try { sessionStorage.removeItem(RELOAD_FLAG); } catch { /* 无 storage 时忽略 */ }
        const root = document.getElementById("root");
        if (root) root.textContent = `画布会话初始化失败，未提交任何草稿：${error instanceof Error ? error.message : String(error)}。请刷新重试。`;
    });
