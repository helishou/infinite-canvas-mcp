import { blocksCompilationDiagnostic, isGlobalCompilationBlocker, type DirectorProduction, type ProductionDiagnostic } from "@basketikun/canvas-agent/drama/production-contract";
import type { CompilationScope } from "@basketikun/canvas-agent/drama/compilation-scope";

type Artifact = DirectorProduction["artifacts"][number];
type Diagnostic = Partial<ProductionDiagnostic>;
export type CompilationOutput = {
    director: DirectorProduction;
    diagnostics: ProductionDiagnostic[];
    continuityReceipt?: unknown;
    exitCode: number;
    scope?: CompilationScope;
    targetIds?: string[];
};

/** Only downgrade this job's outputs. A scoped packet also contains unchanged
 * sibling artifacts so it can be merged with the owner's source. */
export function applyTargetCompileBlocks(director: DirectorProduction, diagnostics: Diagnostic[], targetIds?: string[]) {
    const blocked = new Map<string, Set<string>>();
    for (const item of diagnostics) {
        if (!item.targetId || !blocksCompilationDiagnostic(item)) continue;
        const messages = blocked.get(item.targetId) || new Set<string>();
        messages.add(item.message || item.code || "目标编译受阻");
        blocked.set(item.targetId, messages);
    }
    if (!blocked.size) return;
    const selected = targetIds && new Set(targetIds);
    for (const artifact of director.artifacts) {
        if (selected && !selected.has(artifact.targetId)) continue;
        const messages = blocked.get(artifact.targetId);
        if (!messages) continue;
        const detail = artifact.receipt.diagnostics as Record<string, unknown> | undefined;
        const prior = Array.isArray(detail?.blockers) ? detail.blockers.map(String) : [];
        artifact.status = "draft";
        artifact.receipt = { ...artifact.receipt, diagnostics: { ...detail, blockers: [...new Set([...prior, ...messages])] } };
    }
}

export function hasBlockingArtifactDiagnostics(value: unknown) {
    if (Array.isArray(value)) return value.some(item => item && typeof item === "object" && blocksCompilationDiagnostic(item));
    if (!value || typeof value !== "object") return false;
    const { blockers } = value as Record<string, unknown>;
    return Array.isArray(blockers) && blockers.length > 0;
}

function targetStatus(targetId: string, artifacts: Artifact[], diagnostics: Diagnostic[]) {
    const targets = artifacts.filter(item => item.targetId === targetId);
    if (!targets.length) return `${targetId}：没有产物`;
    const causes = new Set<string>();
    for (const artifact of targets) {
        if (artifact.status === "draft") causes.add("产物处于草稿状态");
        const report = artifact.receipt.diagnostics as Record<string, unknown> | undefined;
        if (report?.accepted === false) causes.add("提示词验收未通过");
        if (report?.formatPass && report.formatPass !== "PASSED") causes.add(`格式校验未通过（${String(report.formatPass)}）`);
        if (Array.isArray(report?.blockers)) for (const blocker of report.blockers) if (String(blocker).trim()) causes.add(String(blocker).trim());
    }
    for (const diagnostic of diagnostics) {
        if (diagnostic.targetId === targetId && diagnostic.message?.trim()) causes.add(diagnostic.message.trim());
    }
    const summary = [...causes].slice(0, 5).join("；") || "编译器未返回具体拒绝原因";
    const statuses = [...new Set(targets.map(item => item.status || "未知状态"))];
    return `${targetId}：${statuses.join("/")}；原因：${summary}`;
}

function noOutputDiagnostic(packet: CompilationOutput, artifacts: Artifact[], scope?: CompilationScope): ProductionDiagnostic | undefined {
    if (packet.exitCode !== 0 && artifacts.length === 0) return {
        code: "COMPILER_EXITED_WITHOUT_OUTPUT", path: "compile.output", severity: "error", blocksCompilation: true, blockingActions: ["compile"],
        message: `编译器以退出码 ${packet.exitCode} 结束，且没有生成任何目标产物。请查看编译器错误日志后修复原因再编译。`,
    };
    if (!scope) return;
    // A scene or Shot is a selector, not necessarily the ID of an output.
    // Preserve explicit target constraints: a dependency alone cannot count as
    // success when the requested Clip has no ready prompt.
    const requested = new Set(scope.targetIds || []);
    const outputIds = packet.targetIds || scope.targetIds || [];
    const direct = outputIds.filter(id => requested.has(id));
    const required = direct.length ? direct : outputIds;
    if (!required.length || artifacts.some(item => item.status === "ready" && required.includes(item.targetId))) return;
    const statuses = required.map(id => targetStatus(id, artifacts, packet.diagnostics));
    return {
        code: "SCOPED_COMPILATION_HAS_NO_READY_OUTPUT", path: "compile.output", severity: "error", blocksCompilation: true, blockingActions: ["compile"],
        message: `本次编译范围内没有可用产物（${statuses.join("；")}）。请根据各目标诊断修正输入后重新编译。`,
    };
}

/** Fresh completion, recovery and apply must agree about the same immutable
 * packet. The extra no-output explanation belongs to the job, never the packet. */
export function compilationOutcome(packet: CompilationOutput, scope = packet.scope) {
    const selected = packet.targetIds && new Set(packet.targetIds);
    const artifacts = packet.director.artifacts.filter(item => !selected || selected.has(item.targetId));
    const unusable = noOutputDiagnostic(packet, artifacts, scope);
    const blocked = Boolean(unusable) || packet.diagnostics.some(isGlobalCompilationBlocker);
    return {
        status: blocked ? "blocked" as const : "succeeded" as const,
        diagnostics: unusable ? [...packet.diagnostics, unusable] : packet.diagnostics,
        artifacts, unusable,
    };
}
