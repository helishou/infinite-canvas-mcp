import assert from "node:assert/strict";
import test from "node:test";
import { includeClipRefreshesByDefault } from "./drama-production-routes.js";

// 动机：生成回执 clipRefreshes 实测占 91,832 字符（整包 ~100KB），与摘要/定向读无关；
// 只有网页工作台走的 view=full（调用不带 view）默认保持返回，避免网页能力倒退。
test("只有 full 视图默认返回生成回执，摘要与定向读都不返回", () => {
    assert.equal(includeClipRefreshesByDefault("full", undefined), true);
    // 路由里 view 缺省时按 full 处理（productionReadSchema 的默认值），网页正是这条路径。
    assert.equal(includeClipRefreshesByDefault(undefined, undefined), true);

    for (const view of ["summary", "source", "artifact_index", "artifact", "artifacts", "numbering", "clip_workbench", "shot_workbench", "subject_workbench"]) {
        assert.equal(includeClipRefreshesByDefault(view, undefined), false, `${view} 不该默认附带生成回执`);
    }
});

test("显式 includeRefreshes 始终优先，且沿用只有 \"false\" 表示关闭的旧语义", () => {
    assert.equal(includeClipRefreshesByDefault("source", "true"), true);
    assert.equal(includeClipRefreshesByDefault("source", true), true);
    assert.equal(includeClipRefreshesByDefault("full", "false"), false);
    assert.equal(includeClipRefreshesByDefault("summary", false), false);
    // 旧行为：只有 "false" 是关闭，其它任意值（含 "0"）都算开启。
    assert.equal(includeClipRefreshesByDefault("source", "0"), true);
    assert.equal(includeClipRefreshesByDefault("source", ""), true);
});
