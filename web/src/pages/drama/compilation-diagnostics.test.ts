import test from "node:test";
import assert from "node:assert/strict";
import { mergeScopedCompilationDiagnostics, orderedCompilationDiagnostics, targetCompileReasons } from "./compilation-diagnostics";

test("generation-only errors and advisory diagnostics stay visible without becoming Clip compile errors", () => {
    const notices = [
        { code: "MEDIA", targetId: "A", severity: "error", blockingActions: ["generate"] },
        { code: "ADVICE", affectedTargets: ["A", "B"], severity: "error", blockingActions: [] },
        { code: "UNVERIFIED", targetId: "B", severity: "unverified" },
    ];
    const explicit = { code: "FORMAT", shotId: "SA", severity: "warning", blockingActions: ["compile"], message: "Fix camera" };
    const legacy = { code: "LEGACY", targetId: "C", severity: "error" };
    const issues = [notices[2], ...notices.slice(0, 2), explicit, legacy];
    const scope = new Set(["A", "SA"]);
    const ordered = orderedCompilationDiagnostics(issues, scope);
    assert.deepEqual(ordered, [notices[0], notices[1], explicit, legacy, notices[2]]);
    assert.deepEqual(targetCompileReasons(ordered, scope, [" Fix camera ", "Fix timing"]), ["Fix camera", "Fix timing"]);
    assert.deepEqual(targetCompileReasons(ordered, new Set(["B"])), []);
    assert.deepEqual(targetCompileReasons(ordered, new Set(["C"])), ["LEGACY"]);
});

test("refreshing one Clip removes its stale Shot diagnostics without erasing sibling issues", () => {
    const previous = [
        { targetId: "A", shotId: "SA", affectedTargets: ["A", "B"], severity: "error", message: "Shared" },
        { targetId: "A", severity: "error", message: "Old" },
        { targetId: "C", affectedTargets: ["A"], severity: "error", message: "Also C" },
    ];
    const fresh = [{ targetId: "A", severity: "warning", message: "New" }];
    const scope = new Set(["A", "SA"]);
    const merged = mergeScopedCompilationDiagnostics(previous, fresh, scope, false);
    assert.deepEqual(targetCompileReasons(merged, scope), []);
    assert.deepEqual(targetCompileReasons(merged, new Set(["B"])), ["Shared"]);
    assert.deepEqual(targetCompileReasons(merged, new Set(["C"])), ["Also C"]);
    assert.deepEqual(previous[0].affectedTargets, ["A", "B"]);
    assert.deepEqual(mergeScopedCompilationDiagnostics(previous, fresh, scope, true), fresh);
});
