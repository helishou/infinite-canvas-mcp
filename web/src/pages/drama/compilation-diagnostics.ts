import { blocksCompilationDiagnostic } from "@basketikun/canvas-agent/drama/production-contract";
import type { ProductionCompilationDiagnostic as Diagnostic } from "@/services/backend-api";

export function diagnosticTouches(item: Diagnostic, ids: ReadonlySet<string>) {
    return [item.targetId, item.shotId, ...(item.affectedTargets || [])].some(id => id && ids.has(String(id)));
}

export function mergeScopedCompilationDiagnostics(previous: Diagnostic[], current: Diagnostic[], touched: ReadonlySet<string>, replaceAll: boolean) {
    if (replaceAll) return current;
    const retained = previous.flatMap(item => {
        if (!diagnosticTouches(item, touched)) return [item];
        const affectedTargets = (item.affectedTargets || []).filter(id => !touched.has(String(id)));
        const targetId = item.targetId && touched.has(item.targetId) ? undefined : item.targetId;
        const shotId = item.shotId && touched.has(item.shotId) ? undefined : item.shotId;
        if (!affectedTargets.length && !targetId && !shotId) return [];
        // A multi-target issue survives for its untouched siblings, without
        // retaining the refreshed Clip or Shot as a second route back to it.
        return [{ ...item, affectedTargets, targetId, shotId }];
    });
    return [...retained, ...current];
}

/** Keep the compiler's order inside each bucket and all advice in the details. */
export function orderedCompilationDiagnostics(items: Diagnostic[], failed: ReadonlySet<string>) {
    const related: Diagnostic[] = [], blockers: Diagnostic[] = [], notices: Diagnostic[] = [];
    for (const item of items) {
        if (diagnosticTouches(item, failed)) related.push(item);
        else if (blocksCompilationDiagnostic(item)) blockers.push(item);
        else notices.push(item);
    }
    return [...related, ...blockers, ...notices];
}

export function targetCompileReasons(items: Diagnostic[], ids: ReadonlySet<string>, persisted: readonly string[] = []) {
    const messages = items
        .filter(item => diagnosticTouches(item, ids) && blocksCompilationDiagnostic(item))
        .map(item => item.message || item.code || "");
    return [...new Set([...messages, ...persisted].map(message => message.trim()).filter(Boolean))];
}
