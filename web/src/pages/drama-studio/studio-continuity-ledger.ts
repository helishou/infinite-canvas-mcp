type Row = Record<string, unknown>;

const COLLECTIONS = ["facts", "timelines", "initial", "events", "requirements", "coverage"] as const;

const rowId = (row: Row) => String(row.id || `${String(row.timeline_id || "")}:${String(row.fact_id || "")}`);

/** 比较已保存账本与面板提交的账本，生成最小结构化改动集合（无变化返回空数组）。 */
export function continuityLedgerChanges(currentLedger: Row | undefined, nextLedger: Row) {
    return COLLECTIONS.flatMap(collection => {
        const before = Array.isArray(currentLedger?.[collection]) ? currentLedger![collection] as Row[] : [];
        const after = Array.isArray(nextLedger[collection]) ? nextLedger[collection] as Row[] : [];
        const previous = new Map(before.map(row => [rowId(row), row]));
        const next = new Map(after.map(row => [rowId(row), row]));
        return [
            ...before.filter(row => !next.has(rowId(row))).map(row => ({ collection, action: "delete" as const, id: rowId(row) })),
            ...after.filter(row => !previous.has(rowId(row)) || JSON.stringify(previous.get(rowId(row))) !== JSON.stringify(row))
                .map(row => ({ collection, action: "upsert" as const, id: rowId(row), value: row })),
        ];
    });
}
