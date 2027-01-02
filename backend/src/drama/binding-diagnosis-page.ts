import { createHash } from "node:crypto";
import { MAX_TOOL_OUTPUT_BYTES } from "../mcp-payload-limit.js";
import type { EpisodeProductionService } from "./production.js";

type Report = ReturnType<EpisodeProductionService["diagnoseBindings"] | EpisodeProductionService["diagnoseDramaBindings"]>;
type Owner = { kind: "episode" | "scene" | "canvas" | "drama"; id: string; segmentId?: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const fail = (code: string): never => { throw Object.assign(new Error(code), { code }); };

/** Assets and integrity issues advance together. Both counts always describe the complete
 * read, including pages after the shorter list is exhausted. Bind to the evidence too:
 * canvas/reference or archive changes need not advance the production revision. */
export function bindingDiagnosisPage(report: Report, owner: Owner, pageSize: number, cursor?: string) {
    const { assets, integrity, ...header } = report;
    const total = Math.max(assets.length, integrity.issues.length);
    const selection = digest(JSON.stringify([owner, pageSize, report]));
    const encode = (offset: number, byteOffset = 0) =>
        Buffer.from(JSON.stringify({ selection, offset, byteOffset })).toString("base64url");
    let offset = 0, byteOffset = 0;
    if (cursor !== undefined) {
        let pos;
        try { pos = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { return fail("INVALID_CURSOR"); }
        if (!pos || !Number.isSafeInteger(pos.offset) || pos.offset < 0 || !Number.isSafeInteger(pos.byteOffset) || pos.byteOffset < 0) return fail("INVALID_CURSOR");
        if (pos.selection !== selection) return fail("READ_CURSOR_EXPIRED");
        if (pos.offset >= Math.max(total, 1)) return fail("INVALID_CURSOR");
        ({ offset, byteOffset } = pos);
    }
    const next = (nextCursor: string | null) => ({
        nextCursor, nextRead: nextCursor ? { tool: "production_diagnose_bindings", input: { ...owner, pageSize, cursor: nextCursor } } : null,
    });
    const pageOf = (count: number) => {
        const assetPage = assets.slice(offset, offset + count), issues = integrity.issues.slice(offset, offset + count);
        return { ...header, assets: assetPage, totalAssets: assets.length, assetOffset: Math.min(offset, assets.length), returnedAssets: assetPage.length,
            integrity: { ...integrity, issues, totalIssues: integrity.issues.length, offset: Math.min(offset, integrity.issues.length), returnedCount: issues.length },
            pageSize, ...next(offset + count < total ? encode(offset + count) : null) };
    };
    // MCP measures the serialized content envelope (JSON inside text), not just its inner string.
    const fits = (bindings: unknown) => !MAX_TOOL_OUTPUT_BYTES || Buffer.byteLength(JSON.stringify({
        content: [{ type: "text", text: JSON.stringify({ ok: true, bindings }) }],
    })) <= MAX_TOOL_OUTPUT_BYTES;
    if (!byteOffset) {
        let count = Math.max(1, Math.min(pageSize, total - offset));
        for (;;) {
            const page = pageOf(count);
            if (fits(page)) return page;
            if (count === 1) break;
            count = Math.max(1, Math.floor(count / 2));
        }
    }
    // Even a single asset's consumers, draft binding, or one long integrity message
    // can exceed the whole response cap. Return the same one-row page as lossless JSON.
    const bytes = Buffer.from(JSON.stringify(pageOf(1))), sha256 = createHash("sha256").update(bytes).digest("hex");
    if (byteOffset >= bytes.length || (bytes[byteOffset] & 0xc0) === 0x80) return fail("INVALID_CURSOR");
    let size = Math.min(bytes.length - byteOffset, MAX_TOOL_OUTPUT_BYTES || bytes.length);
    for (;;) {
        let end = byteOffset + size;
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        if (end <= byteOffset) return fail("OUTPUT_TOO_LARGE");
        const chunk = { format: "bindings-page-json", pageOffset: offset, sha256, bytes: bytes.length, offset: byteOffset,
            text: bytes.toString("utf8", byteOffset, end), complete: end === bytes.length };
        const piece = { chunk, ...next(end < bytes.length ? encode(offset, end) : offset + 1 < total ? encode(offset + 1) : null) };
        if (fits(piece)) return piece;
        size = Math.floor(size / 2);
    }
}
