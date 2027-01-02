import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { currentCompilationArtifact } from "../drama/compilation-scope.js";
import { directorProductionSchema, activeProductionOperationSchema, canonicalProduction, isSubjectPromptAssembly, productionContractVersion, productionPreflightRequestSchema, diagnosticBlocksAction, type DirectorProduction, type SourceValidator, sourceValidatorSchema, type ProductionDiagnostic, type ProductionPreflight } from "../drama/production-contract.js";
import { productionOperationContract, schemaDiagnostics, ProductionValidationError, applyDirectorSourcePatch, continuityBoundaryDiagnostics } from "../drama/production-validation.js";

// 原生制作校验运行时：只承载随包发布的 bundled-production-validator 与原生制作合同。
// 旧的外部 Acheng/acheng-director 引擎（active.json、versions、module-registry、
// runtime scripts）已移除，业务代码不得再解析 .canvas-runtime 或 .agents/runtime 下的旧包。

let discoveredPython: string | undefined;
let discoveredPythonLauncher: string[] | undefined;
let useDiscoveredPythonLauncher = false;

/** Resolve the Python interpreter once; an explicitly configured executable never silently falls back. */
export function resolveProductionPython() {
    if (process.env.CANVAS_PYTHON) {
        if (!fs.existsSync(process.env.CANVAS_PYTHON)) throw new Error("Configured CANVAS_PYTHON executable does not exist");
        return process.env.CANVAS_PYTHON;
    }
    if (!discoveredPython) {
        const launchers = process.platform === "win32" ? [["py", "-3"], ["python"]] : [["python3"]];
        for (const [launcher, ...flags] of launchers) {
            try {
                const candidate = execFileSync(launcher, [...flags, "-c", "import sys; print(sys.executable)"], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
                if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
                    discoveredPython = candidate;
                    discoveredPythonLauncher = [launcher, ...flags];
                    useDiscoveredPythonLauncher = process.platform === "win32" && candidate.toLowerCase().includes(`${path.sep}windowsapps${path.sep}`);
                    break;
                }
            } catch { /* A stale system launcher may coexist with a working Python. */ }
        }
        if (!discoveredPython && process.platform === "win32") {
            // Windows Store app aliases can run through PowerShell but not spawn directly.
            try {
                const prefix = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "python -c 'import sys; print(sys.base_prefix)'"], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
                const candidate = path.join(prefix, "python.exe");
                if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
                    discoveredPython = candidate;
                    discoveredPythonLauncher = ["python"];
                    useDiscoveredPythonLauncher = candidate.toLowerCase().includes(`${path.sep}windowsapps${path.sep}`);
                }
            } catch { /* Report unavailable below; never install a replacement interpreter. */ }
        }
        if (!discoveredPython) throw new Error("Cannot resolve production Python; set CANVAS_PYTHON to an existing Python executable");
        if (!path.isAbsolute(discoveredPython) || !fs.existsSync(discoveredPython)) throw new Error("Resolved production Python executable does not exist");
    }
    return discoveredPython;
}

export function runProductionPython(args: string[], options: ExecFileSyncOptionsWithStringEncoding) {
    const python = resolveProductionPython();
    const runDiscoveredLauncher = () => {
        if (!discoveredPythonLauncher) return undefined;
        const result = spawnSync(discoveredPythonLauncher[0], [...discoveredPythonLauncher.slice(1), ...args], options as SpawnSyncOptionsWithStringEncoding);
        if (result.error) throw result.error;
        if (result.status !== 0) {
            const error = new Error(String(result.stderr || result.stdout || `Production Python exited with ${result.status ?? result.signal ?? "unknown status"}`)) as NodeJS.ErrnoException & { status?: number; stdout?: string; stderr?: string; signal?: NodeJS.Signals | null };
            error.status = result.status ?? undefined;
            error.stdout = result.stdout || "";
            error.stderr = result.stderr || "";
            error.signal = result.signal;
            throw error;
        }
        return result.stdout || "";
    };
    if (process.platform === "win32" && !process.env.CANVAS_PYTHON && useDiscoveredPythonLauncher) return runDiscoveredLauncher()!;
    try { return execFileSync(python, args, options); }
    catch (error: any) {
        if (process.platform !== "win32" || process.env.CANVAS_PYTHON || !["EPERM", "ENOENT", "EBUSY"].includes(error.code)) throw error;
        if (discoveredPythonLauncher) {
            useDiscoveredPythonLauncher = true;
            try { return runDiscoveredLauncher()!; }
            catch (launcherError: any) {
                if (!["EPERM", "ENOENT", "EBUSY"].includes(launcherError?.code)) throw launcherError;
            }
        }
        const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
        const invocation = `& python ${args.map(literal).join(" ")}`;
        const command = `$OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$OutputEncoding; [Console]::OutputEncoding=$OutputEncoding; $payload=[Console]::In.ReadToEnd(); if($payload.Length){$payload | ${invocation}}else{${invocation}}; exit $LASTEXITCODE`;
        return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], options);
    }
}

const execFileAsync = (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding): Promise<string> => {
    const { input, ...execOptions } = options;
    const effectiveOptions = input === undefined ? execOptions : { ...execOptions, stdio: ["pipe", "pipe", "pipe"] as const };
    return new Promise((resolve, reject) => {
        let stdinError: Error | undefined;
        const child = execFile(file, args, effectiveOptions, (error, stdout, stderr) => {
            if (error) {
                Object.assign(error, { stdout: stdout || "", stderr: stderr || "" });
                reject(error);
            } else if (stdinError) {
                Object.assign(stdinError, { stdout: stdout || "", stderr: stderr || "" });
                reject(stdinError);
            } else resolve(String(stdout || ""));
        });
        // A child that exits before reading all input closes this pipe. Wait for
        // its exit callback so its actual failure and stderr reach the caller.
        child.stdin?.on("error", error => { stdinError = error; });
        if (input !== undefined) child.stdin?.end(input as string | Buffer);
        else child.stdin?.end();
    });
};

export async function resolveProductionPythonAsync(): Promise<string> {
    if (process.env.CANVAS_PYTHON) {
        if (!fs.existsSync(process.env.CANVAS_PYTHON)) throw new Error("Configured CANVAS_PYTHON executable does not exist");
        return process.env.CANVAS_PYTHON;
    }
    if (discoveredPython) return discoveredPython;
    const launchers = process.platform === "win32" ? [["py", "-3"], ["python"]] : [["python3"]];
    for (const [launcher, ...flags] of launchers) {
        try {
            const candidate = (await execFileAsync(launcher, [...flags, "-c", "import sys; print(sys.executable)"], { windowsHide: true, encoding: "utf8" })).trim();
            if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
                discoveredPython = candidate;
                discoveredPythonLauncher = [launcher, ...flags];
                useDiscoveredPythonLauncher = process.platform === "win32" && candidate.toLowerCase().includes(`${path.sep}windowsapps${path.sep}`);
                break;
            }
        } catch { /* Try the next installed launcher; never install or substitute an interpreter. */ }
    }
    if (!discoveredPython && process.platform === "win32") {
        try {
            const prefix = (await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "python -c 'import sys; print(sys.base_prefix)'"], { windowsHide: true, encoding: "utf8" })).trim();
            const candidate = path.join(prefix, "python.exe");
            if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
                discoveredPython = candidate;
                discoveredPythonLauncher = ["python"];
                useDiscoveredPythonLauncher = candidate.toLowerCase().includes(`${path.sep}windowsapps${path.sep}`);
            }
        } catch { /* Report unavailable below; never install a replacement interpreter. */ }
    }
    if (!discoveredPython) throw new Error("Cannot resolve production Python; set CANVAS_PYTHON to an existing Python executable");
    if (!path.isAbsolute(discoveredPython) || !fs.existsSync(discoveredPython)) throw new Error("Resolved production Python executable does not exist");
    return discoveredPython;
}

/** runProductionPython 的异步镜像：同一 Windows 发现启动器 / PowerShell 回退链，但把 Python 子进程放异步，不阻塞调用方事件循环。 */
export async function runProductionPythonAsync(args: string[], options: ExecFileSyncOptionsWithStringEncoding): Promise<string> {
    const python = await resolveProductionPythonAsync();
    const runDiscoveredLauncher = async (): Promise<string | undefined> => {
        if (!discoveredPythonLauncher) return undefined;
        return await execFileAsync(discoveredPythonLauncher[0], [...discoveredPythonLauncher.slice(1), ...args], options);
    };
    if (process.platform === "win32" && !process.env.CANVAS_PYTHON && useDiscoveredPythonLauncher) return (await runDiscoveredLauncher())!;
    try {
        return await execFileAsync(python, args, options);
    } catch (error: any) {
        if (process.platform !== "win32" || process.env.CANVAS_PYTHON || !["EPERM", "ENOENT", "EBUSY"].includes(error.code)) throw error;
        if (discoveredPythonLauncher) {
            useDiscoveredPythonLauncher = true;
            try { return (await runDiscoveredLauncher())!; }
            catch (launcherError: any) {
                if (!["EPERM", "ENOENT", "EBUSY"].includes(launcherError?.code)) throw launcherError;
            }
        }
        const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
        const invocation = `& python ${args.map(literal).join(" ")}`;
        const command = `$OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$OutputEncoding; [Console]::OutputEncoding=$OutputEncoding; $payload=[Console]::In.ReadToEnd(); if($payload.Length){$payload | ${invocation}}else{${invocation}}; exit $LASTEXITCODE`;
        return await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], options);
    }
}

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const bundledValidatorDirectory = path.resolve(moduleDirectory, path.basename(path.dirname(moduleDirectory)) === "src"
    ? "../../dist/bundled-production-validator" : "../bundled-production-validator");

/** Native creation uses only the package's shipped validator, never an invented compiler identity. */
export function bundledSourceValidatorIdentity(): SourceValidator {
    const manifestPath = path.join(bundledValidatorDirectory, "manifest.json");
    if (fs.lstatSync(manifestPath).isSymbolicLink()) throw new Error("制作源校验清单不能使用符号链接");
    const manifest = fs.readFileSync(manifestPath);
    const parsed = JSON.parse(manifest.toString("utf8"));
    const expectedFiles = ["validate-source.py", "source_contract.py", "canvas_subject_prompt_v2.py", "canvas_model_contract.py", "continuity_v2.py", "LICENSE", "NOTICE", "PROVENANCE.md"];
    if (Object.keys(parsed.files || {}).length !== expectedFiles.length) throw new Error("制作源校验清单无效");
    for (const name of expectedFiles) {
        const file = path.join(bundledValidatorDirectory, name);
        if (fs.lstatSync(file).isSymbolicLink() || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== parsed.files[name])
            throw new Error("制作源校验文件已改变：" + name);
    }
    return sourceValidatorSchema.parse({ kind: "canvas-bundled-source-validator", formatVersion: parsed.version,
        manifestHash: crypto.createHash("sha256").update(manifest).digest("hex") });
}

export function nativeContinuityRuntimeId(identity = bundledSourceValidatorIdentity()) {
    return identity.kind + ":continuity:" + identity.manifestHash;
}

// 源稿合同校验的响应缓存（按 validator 身份 + payload 哈希）。
const sourceContractResponseCache = new Map<string, string>();

async function runBundledValidator(input: Record<string, unknown>) {
    const identity = bundledSourceValidatorIdentity();
    const payload = JSON.stringify(input);
    const cacheKey = crypto.createHash("sha256").update(identity.manifestHash + ":" + payload).digest("hex");
    let raw = sourceContractResponseCache.get(cacheKey);
    if (!raw) {
        raw = await runProductionPythonAsync(["-I", "-B", "-X", "utf8", path.join(bundledValidatorDirectory, "validate-source.py")], {
            cwd: bundledValidatorDirectory, windowsHide: true, encoding: "utf8", input: payload,
        });
        if (sourceContractResponseCache.size >= 256) sourceContractResponseCache.clear();
        sourceContractResponseCache.set(cacheKey, raw);
    }
    const output = JSON.parse(raw);
    if (canonicalProduction(sourceValidatorSchema.parse(output.validatorIdentity)) !== canonicalProduction(identity))
        throw new Error("生产源校验版本在检查期间变化，请重试");
    return output;
}

export type ProductionSourceValidationScope = { shotIds: string[] };

function legacyFormatDiagnostic(): ProductionDiagnostic {
    return { code: "UNSUPPORTED_PRODUCTION_FORMAT", path: "director.source", message: "旧版导演源稿依赖的外部导演引擎已移除；请先迁移为当前原生 Subject Prompt 制作源稿。", severity: "error" };
}

/** Production v2 source validation is bundled and independent of any external compiler package. */
export async function auditProductionContinuity(director: DirectorProduction, targetIds?: string[], diagnosticOnly = false) {
    if (!isSubjectPromptAssembly(director.source)) throw new ProductionValidationError([legacyFormatDiagnostic()]);
    const report = await runBundledValidator({ action: "continuity", source: director.source, target_ids: targetIds });
    return { ...report, validatorRuntimeId: nativeContinuityRuntimeId(report.validatorIdentity), diagnosticOnly };
}

function normalizeSourceDiagnostics(director: DirectorProduction, stage: "edit" | "publish" | "generate", scope: ProductionSourceValidationScope | undefined, sourceDiagnostics: ProductionDiagnostic[]) {
    for (const item of sourceDiagnostics) {
        if (item.code === "INVALID_SUBJECT_SOURCE" && item.path.includes("subject_usages.pictureBindingIds")
            && item.message.startsWith("Missing or ambiguous default binding for ")) {
            item.blockingActions = ["generate"];
            item.blocksCompilation = false;
        }
    }
    // Continuity readiness is target-scoped and comes from the persisted Backend
    // report. Source validation keeps a partial authored draft editable/publishable.
    for (const item of sourceDiagnostics) if (String(item.code).startsWith("CONTINUITY_")) item.severity = "warning";
    return [...sourceDiagnostics, ...(scope ? [] : continuityBoundaryDiagnostics(director, stage))];
}

export async function validateProductionSource(director: DirectorProduction, stage: "edit" | "publish" | "generate", scope?: ProductionSourceValidationScope): Promise<ProductionDiagnostic[]> {
    if (!isSubjectPromptAssembly(director.source)) return [legacyFormatDiagnostic()];
    const source = scope?.shotIds.length ? { ...director.source, _canvas_source_validation_scope: { shotIds: scope.shotIds } } : director.source;
    const response = await runBundledValidator({ source, artifacts: director.artifacts || [], stage });
    return normalizeSourceDiagnostics(director, stage, scope, response.diagnostics);
}

/**
 * 原生制作操作合同查询。旧实现会读取外部运行包的 module-registry.json 与模块文件；
 * 外部运行包移除后，这里只返回 TypeScript 侧的原生操作声明与指南。
 * runtimeId/moduleId/moduleFile/sourceContract 仅为兼容旧查询参数保留形状：
 * 模块与包内源合同不再可读，显式请求时给出清晰的 ENOENT 错误。
 */
export function getProductionContract(
    _runtimeId?: string,
    operationType?: string,
    moduleId?: string,
    includeDetails: { requests?: boolean; patchFields?: boolean; sourceContract?: boolean; moduleFile?: string; chunkBytes?: number; cursor?: string } = {},
) {
    const guide = !operationType && !moduleId && !includeDetails.requests && !includeDetails.patchFields && !includeDetails.sourceContract;
    const noBundle = "未配置导演运行包；仍可查看原生制作操作的参数。";
    if (moduleId || includeDetails.moduleFile || includeDetails.sourceContract) {
        throw Object.assign(new Error("未安装导演运行包，无法读取包内模块或源稿校验合同；可单独查询原生制作操作。"), { code: "ENOENT" });
    }
    if (guide) {
        const operationTypes = activeProductionOperationSchema.options.map(option => option.shape.type.value);
        return {
            queryGuide: {
                purpose: "按需查看制作操作的参数。省略查询范围时只返回本指南。",
                operationType: "传 contract.operations[].type 中的精确值，读取单个操作的 schema、示例和前置条件。",
                moduleId: "外部导演模块包已移除；原生制作能力全部由内置操作合同与制作源校验器提供。",
                optionalDetails: {
                    includeRequests: "与 operationType 一起传入，读取 edit/publish/compile/generate 请求 schema。",
                    includePatchFields: "与 operationType 一起传入，读取完整 patch_director_source 字段 allowlist。",
                    includeSourceContract: "外部源稿合同已并入随包校验器，不再通过该参数读取。",
                },
                examples: [
                    { operationType: "set_episode_story_beats" },
                    { operationType: "patch_director_source", includePatchFields: true },
                ],
                availableOperationTypes: operationTypes,
                availableModuleIds: [],
            },
            engine: null,
            notice: noBundle,
        };
    }
    const contract = productionOperationContract(operationType!, includeDetails);
    return { ...contract, engine: null, notice: noBundle,
        contractHash: crypto.createHash("sha256").update(canonicalProduction(contract)).digest("hex"),
        ...(includeDetails.cursor || includeDetails.chunkBytes ? {} : { contractReuse: { sameHashReusable: true,
            guidance: "同一 contractHash 的操作声明可直接复用。" } }) };
}

/** Shared file/Backend check. File checks cannot establish online ownership. */
export async function preflightDirector(raw: unknown, stage: "edit" | "publish" | "generate" = "edit"): Promise<ProductionPreflight> {
    const diagnostics = schemaDiagnostics(directorProductionSchema, raw, "director");
    const result: ProductionPreflight = { valid: false, contractVersion: productionContractVersion, engine: null, revision: null, diagnostics, generationReady: false };
    if (diagnostics.length) return result;
    const director = directorProductionSchema.parse(raw);
    result.engine = director.engine || null;
    if (director.sourceValidator) result.sourceValidator = director.sourceValidator;
    const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
    if (digest(canonicalProduction(director.source)) !== director.sourceHash) diagnostics.push({ code: "SOURCE_HASH_MISMATCH", path: "director.sourceHash", message: "Source hash differs from the full authored source", severity: "error" });
    for (const [index, artifact] of director.artifacts.entries()) {
        if (digest(artifact.prompt) !== artifact.sha256) diagnostics.push({ code: "PROMPT_HASH_MISMATCH", path: `director.artifacts.${index}.sha256`, targetId: artifact.targetId, message: "Prompt byte hash differs", severity: "error" });
        if (artifact.status === "ready" && (!currentCompilationArtifact(director, artifact) || artifact.receipt.promptHash !== artifact.sha256)) diagnostics.push({ code: "STALE_RECEIPT", path: `director.artifacts.${index}.receipt`, targetId: artifact.targetId, message: "Receipt differs from its source or prompt", severity: "error" });
    }
    try {
        if (isSubjectPromptAssembly(director.source)) {
            result.sourceValidator = bundledSourceValidatorIdentity();
            diagnostics.push(...await validateProductionSource(director, stage));
        } else {
            diagnostics.push(legacyFormatDiagnostic());
        }
    }
    catch (error) { diagnostics.push({ code: "ENGINE_UNAVAILABLE", path: "director.sourceValidator", message: error instanceof Error ? error.message : String(error), severity: "error" }); }
    diagnostics.push({ code: "ONLINE_CONTEXT_UNVERIFIED", path: "director.assets", message: "Media ownership, approvals, model availability and current revision require Backend preflight", severity: "unverified" });
    result.valid = !diagnostics.some(item => diagnosticBlocksAction(item, stage));
    return result;
}

/** Offline formal-request envelope; missing Backend context stays unverified. */
export async function preflightProductionRequest(raw: unknown, production?: { revision: number; draft: { director?: DirectorProduction }; published?: { director?: DirectorProduction } | null; publishedVersion?: number }): Promise<ProductionPreflight> {
    const diagnostics = schemaDiagnostics(productionPreflightRequestSchema, raw);
    const result: ProductionPreflight = { valid: false, contractVersion: productionContractVersion, engine: production?.draft.director?.engine || null, revision: production?.revision ?? null, diagnostics, generationReady: false };
    if (diagnostics.length) return result;
    const input = productionPreflightRequestSchema.parse(raw);
    if (production && input.request.expectedRevision !== production.revision) diagnostics.push({ code: "REVISION_CONFLICT", path: "request.expectedRevision", message: `Snapshot revision is ${production.revision}`, severity: "error" });
    let director = structuredClone(input.action === "generate" ? production?.published?.director : production?.draft.director);
    if (input.action === "generate" && production && production.publishedVersion !== input.request.version) diagnostics.push({ code: "VERSION_CONFLICT", path: "request.version", message: "Published snapshot version differs", severity: "error" });
    if (input.action === "edit") for (const [index, operation] of input.request.ops.entries()) {
        try {
            if (operation.type === "set_director_production") director = structuredClone(operation.director);
            else if (operation.type === "patch_director_source") {
                if (!director) throw new Error("缺少导演制作稿");
                applyDirectorSourcePatch(director, operation.entity, operation.id, operation.patch);
            } else if (operation.type === "set_director_brief" && director) applyDirectorSourcePatch(director, "brief", undefined, { value: operation.brief });
            else if (operation.type === "set_director_workflow" && director) director.workflow = { ...director.workflow, ...operation.patch };
            else diagnostics.push({ code: "OPERATION_CONTEXT_UNVERIFIED", path: `request.ops.${index}`, message: "This operation requires Backend object/ownership checks", severity: "unverified" });
        } catch (error) { diagnostics.push({ code: "INVALID_OPERATION", path: `request.ops.${index}`, targetId: "id" in operation ? String(operation.id) : undefined, message: error instanceof Error ? error.message : String(error), severity: "error" }); break; }
    }
    if (!diagnostics.some(item => diagnosticBlocksAction(item, input.action)) && director) {
        const checked = await preflightDirector(director, input.action === "edit" ? "edit" : input.action === "publish" ? "publish" : "generate");
        diagnostics.push(...checked.diagnostics); result.engine = checked.engine; result.sourceValidator = checked.sourceValidator;
    } else diagnostics.push({ code: "ONLINE_CONTEXT_UNVERIFIED", path: "production", message: "Current production and Backend checks remain unverified", severity: "unverified" });
    result.valid = !diagnostics.some(item => diagnosticBlocksAction(item, input.action));
    return result;
}
