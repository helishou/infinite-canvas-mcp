import crypto from "node:crypto";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { canonicalProduction } from "./production-canonical.js";
import type { DirectorProduction, ProductionDiagnostic, ProductionPreflight } from "./production-contract.js";
import type { CompilationScope } from "./compilation-scope.js";
import type { compileAchengDirector } from "../skills/acheng.js";

type Files = Record<string, string | undefined>;
type CompilerInput = { director: DirectorProduction; references: Files };
type ManifestInput = {
    owner: string; id: string; director: DirectorProduction; input: DirectorProduction;
    boundFiles: Files; digests: Record<string, string>; scope: CompilationScope | null; targets: string[];
    reusable: { targetId: string; sha256: string }[]; references: { identity: string; sha256: string }[];
    includeResolvedSources: boolean;
};
export type CompilationWorkerInputs = {
    manifest: ManifestInput;
    preflight: CompilerInput;
    compile: CompilerInput & { directory: string };
};
export type CompilationWorkerResults = {
    manifest: ReturnType<typeof buildManifest>;
    preflight: ProductionPreflight;
    compile: ReturnType<typeof compileAchengDirector>;
};
export type CompilationWorkerReply<K extends keyof CompilationWorkerInputs> =
    | { result: CompilationWorkerResults[K] } | { blocked: ProductionDiagnostic[] } | { error: string };

const digest = (value: unknown) => crypto.createHash("sha256").update(canonicalProduction(value)).digest("hex");

// The preflight and manifest must resolve the same reference, including an
// inherited identity on a nested file and the compiler's explicit override.
function resolveSource(source: DirectorProduction["source"], files: Files): DirectorProduction["source"] {
    const walk = (node: unknown, assetId?: string): unknown => {
        if (Array.isArray(node)) return node.map(item => walk(item, assetId));
        if (!node || typeof node !== "object") return node;
        const entry = node as Record<string, unknown>;
        const id = (typeof entry._compiler_source_asset_id === "string" && entry._compiler_source_asset_id)
            || (typeof entry.id === "string" && entry.id) || assetId;
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(entry)) {
            if ((key === "file" || key === "approved_file") && typeof value === "string" && !path.isAbsolute(value) && id) {
                out[key] = files[`${id}\0asset`] ?? value;
            } else out[key] = walk(value, id);
        }
        return out;
    };
    return walk(source) as DirectorProduction["source"];
}

function buildManifest(data: ManifestInput) {
    // Keep the v2 persisted fingerprint byte-compatible, including JSON normalization.
    const inputSource = resolveSource(JSON.parse(JSON.stringify(data.input.source)), data.boundFiles);
    const ownerSource = data.includeResolvedSources
        ? resolveSource(JSON.parse(JSON.stringify(data.director.source)), data.boundFiles) : undefined;
    const normalizedSource = JSON.parse(JSON.stringify(inputSource), (_key, value) => {
        if (typeof value !== "string" || !path.isAbsolute(value)) return value;
        const sha256 = data.digests[path.resolve(value)];
        return sha256 ? "sha256:" + sha256 : value;
    });
    const fingerprint = digest({ version: 2, owner: data.owner, id: data.id, source: normalizedSource,
        assets: data.input.assets, shotInputs: data.input.shotInputs, boundaries: data.input.boundaries,
        engine: data.director.engine, scope: data.scope, targets: data.targets,
        reusable: data.reusable, references: data.references });
    return { fingerprint, ...(data.includeResolvedSources ? { ownerSource, inputSource, resolvedInputSourceHash: digest(inputSource) } : {}) };
}

type Request = { [K in keyof CompilationWorkerInputs]: { kind: K; data: CompilationWorkerInputs[K] } }[keyof CompilationWorkerInputs];

async function run(request: Request): Promise<CompilationWorkerReply<keyof CompilationWorkerInputs>> {
    if (request.kind === "manifest") return { result: buildManifest(request.data) };
    const engine = await import("../skills/acheng.js");
    const { director, references } = request.data;
    const resolveRef = (id: string, label: string) => references[`${id}\0${label}`];
    if (request.kind === "preflight") {
        const source = resolveSource(director.source, references);
        return { result: await engine.preflightCompilationDirector({ ...director, source, sourceHash: digest(source) }, resolveRef) };
    }
    // Queued work already carries the exact source and hash frozen by the manifest.
    const { blocksCompilationDiagnostic, isGlobalCompilationBlocker } = await import("./production-contract.js");
    const checked = await engine.preflightCompilationDirector(director, resolveRef);
    const global = checked.diagnostics.filter(isGlobalCompilationBlocker);
    if (global.length) return { blocked: global };
    const result = engine.compileAchengDirector(director, request.data.directory, resolveRef);
    result.diagnostics.push(...checked.diagnostics.filter(blocksCompilationDiagnostic));
    return { result };
}

const port = parentPort;
if (port) run(workerData).then(result => port.postMessage(result))
    .catch(error => port.postMessage({ error: error instanceof Error ? error.message : String(error) }));
