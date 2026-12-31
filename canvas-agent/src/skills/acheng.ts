import fs from "node:fs";
import { currentCompilationArtifact } from "../drama/compilation-scope.js";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { directorModules, directorProductionSchema, activeProductionOperationSchema, canonicalProduction, isSubjectPromptAssembly, productionContractVersion, productionPreflightRequestSchema, diagnosticBlocksAction, type DirectorProduction, type DirectorEngine, type SourceValidator, sourceValidatorSchema, type ProductionDiagnostic, type ProductionPreflight } from "../drama/production-contract.js";
import { productionOperationContract, schemaDiagnostics, ProductionValidationError, applyDirectorSourcePatch, ref2vaPromptDiagnostics, continuityBoundaryDiagnostics } from "../drama/production-validation.js";

const canvasRepositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export function defaultAchengHome(repositoryRoot = canvasRepositoryRoot): string {
    if (process.env.INFINITE_CANVAS_ACHENG_HOME) return path.resolve(process.env.INFINITE_CANVAS_ACHENG_HOME);
    // Git worktrees have separate checkouts but share one common git directory.
    // Keep the managed runtime beside that common repository so every worktree
    // resolves the same active runtime instead of looking in its own checkout.
    try {
        const commonGitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
            cwd: repositoryRoot, encoding: "utf8", windowsHide: true,
        }).trim();
        if (commonGitDir) return path.join(path.dirname(path.resolve(commonGitDir)), ".canvas-runtime");
    } catch {
        // Source archives and non-Git deployments retain the repository-local default.
    }
    return path.join(repositoryRoot, ".canvas-runtime");
}

let discoveredPython: string | undefined;
let discoveredPythonLauncher: string[] | undefined;
let useDiscoveredPythonLauncher = false;
/** Resolve once; a configured executable never silently falls back. */
export function resolveAchengPython() {
    if (process.env.ACHENG_PYTHON) {
        if (!fs.existsSync(process.env.ACHENG_PYTHON)) throw new Error("Configured ACHENG_PYTHON executable does not exist");
        return process.env.ACHENG_PYTHON;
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
        if (!discoveredPython) throw new Error("Cannot resolve Acheng Python; set ACHENG_PYTHON to an existing Python executable");
        if (!path.isAbsolute(discoveredPython) || !fs.existsSync(discoveredPython)) throw new Error("Resolved Acheng Python executable does not exist");
    }
    return discoveredPython;
}

export function runAchengPython(args: string[], options: ExecFileSyncOptionsWithStringEncoding) {
    const python = resolveAchengPython();
    const runDiscoveredLauncher = () => {
        if (!discoveredPythonLauncher) return undefined;
        const result = spawnSync(discoveredPythonLauncher[0], [...discoveredPythonLauncher.slice(1), ...args], options as SpawnSyncOptionsWithStringEncoding);
        if (result.error) throw result.error;
        if (result.status !== 0) {
            const error = new Error(String(result.stderr || result.stdout || `Acheng Python exited with ${result.status ?? result.signal ?? "unknown status"}`)) as NodeJS.ErrnoException & { status?: number; stdout?: string; stderr?: string; signal?: NodeJS.Signals | null };
            error.status = result.status ?? undefined;
            error.stdout = result.stdout || "";
            error.stderr = result.stderr || "";
            error.signal = result.signal;
            throw error;
        }
        return result.stdout || "";
    };
    if (process.platform === "win32" && !process.env.ACHENG_PYTHON && useDiscoveredPythonLauncher) return runDiscoveredLauncher()!;
    try { return execFileSync(python, args, options); }
    catch (error: any) {
        if (process.platform !== "win32" || process.env.ACHENG_PYTHON || !["EPERM", "ENOENT", "EBUSY"].includes(error.code)) throw error;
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

export async function resolveAchengPythonAsync(): Promise<string> {
    if (process.env.ACHENG_PYTHON) {
        if (!fs.existsSync(process.env.ACHENG_PYTHON)) throw new Error("Configured ACHENG_PYTHON executable does not exist");
        return process.env.ACHENG_PYTHON;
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
    if (!discoveredPython) throw new Error("Cannot resolve Acheng Python; set ACHENG_PYTHON to an existing Python executable");
    if (!path.isAbsolute(discoveredPython) || !fs.existsSync(discoveredPython)) throw new Error("Resolved Acheng Python executable does not exist");
    return discoveredPython;
}

/** runAchengPython 的异步镜像：同一 Windows 发现启动器 / PowerShell 回退链，但把 Python 子进程放异步，不阻塞调用方的事件循环。execFileAsync 的错误形状（spawn 失败 code=EPERM/ENOENT/EBUSY、非零退出 code=数字）与回退判断兼容，错误原样上抛。 */
export async function runAchengPythonAsync(args: string[], options: ExecFileSyncOptionsWithStringEncoding): Promise<string> {
    const python = await resolveAchengPythonAsync();
    const runDiscoveredLauncher = async (): Promise<string | undefined> => {
        if (!discoveredPythonLauncher) return undefined;
        return await execFileAsync(discoveredPythonLauncher[0], [...discoveredPythonLauncher.slice(1), ...args], options);
    };
    if (process.platform === "win32" && !process.env.ACHENG_PYTHON && useDiscoveredPythonLauncher) return (await runDiscoveredLauncher())!;
    try {
        return await execFileAsync(python, args, options);
    } catch (error: any) {
        if (process.platform !== "win32" || process.env.ACHENG_PYTHON || !["EPERM", "ENOENT", "EBUSY"].includes(error.code)) throw error;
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



const H3_COMPILER_FILES = [
    "scripts/compile_h3.py", "scripts/canvas_subject_prompt_v2.py", "scripts/canvas_source_contract.py",
    "scripts/canvas_h3_prompt_policy.py", "scripts/h3_contract.py", "scripts/h3_delivery.py", "scripts/h3_final_format.py",
    "scripts/style_anchor.py", "scripts/reference_bindings.py", "scripts/prompt_delivery.py", "scripts/contract_core.py",
    "scripts/audit_storyboard_quality.py", "scripts/story_contract.py", "scripts/continuity_v2.py",
];
const IMAGE_COMPILER_FILES = [
    "scripts/compile_assets.py", "scripts/asset_plan.py", "scripts/canvas_model_contract.py", "scripts/asset_delivery.py",
    "scripts/prompt_delivery.py", "scripts/reference_bindings.py", "scripts/contract_core.py", "scripts/audit_storyboard_quality.py",
    "scripts/render_delivery_view.py", "scripts/style_anchor.py", "scripts/story_contract.py", "scripts/delivery_integrity.py",
];
type AchengCompilerHashes = { h3: string; image: string };

function digestCompilerFiles(files: Array<{ key: string; path: string }>) {
    const digest = crypto.createHash("sha256");
    for (const file of files) {
        digest.update(file.key).update("\0");
        digest.update(fs.existsSync(file.path) ? fs.readFileSync(file.path) : "<missing>").update("\0");
    }
    return digest.digest("hex");
}

function compilerHashesFor(runtimePath: string, overlayDirectory?: string): AchengCompilerHashes {
    const runtimeModule = fileURLToPath(import.meta.url);
    const projectRoot = overlayDirectory ? path.resolve(overlayDirectory, "../..") : "";
    const projectSkillScripts = projectRoot ? path.join(projectRoot, ".agents/runtime/acheng-director/scripts") : "";
    const runtimeFiles = (files: string[]) => files.map(file => ({ key: `runtime:${file}`, path: path.join(runtimePath, file) }));
    const overlayFiles = (files: string[]) => overlayDirectory ? files.map(file => ({ key: `overlay:${file}`, path: path.join(overlayDirectory, file) })) : [];
    const assetFiles = [
        "compile_assets.py", "asset_plan.py", "post_hooks.py", "asset_delivery.py", "prompt_delivery.py",
        "reference_bindings.py", "contract_core.py", "audit_storyboard_quality.py", "render_delivery_view.py",
    ];
    const projectAssetFiles = projectSkillScripts ? assetFiles.map(file => ({ key: `project:${file}`, path: path.join(projectSkillScripts, file) })) : [];
    const sharedModule = [{ key: "acheng-runtime-module", path: runtimeModule }];
    return {
        h3: digestCompilerFiles([
            ...runtimeFiles(H3_COMPILER_FILES),
            ...overlayFiles(["canvas_subject_prompt_v2.py", "source-contract.py", "live-compile.py", "compat.py"]),
            ...sharedModule,
        ]),
        image: digestCompilerFiles([
            ...runtimeFiles(IMAGE_COMPILER_FILES),
            ...overlayFiles(["live-compile.py", "compat.py"]),
            ...projectAssetFiles,
            ...sharedModule,
        ]),
    };
}

/** Resolve the active engine and, in the dev watcher, the current project-owned compiler overlays. */
function liveCompilerOverlay(runtimePath: string) {
    if (process.env.INFINITE_CANVAS_DEV_WATCH !== "1") return undefined;
    const candidates = [
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/acheng"),
        path.resolve(process.cwd(), "../scripts/acheng"),
    ];
    const directory = candidates.find(candidate => ["canvas_subject_prompt_v2.py", "source-contract.py", "live-compile.py", "compat.py"]
        .every(file => fs.existsSync(path.join(candidate, file))));
    if (!directory) return undefined;
    const digest = crypto.createHash("sha256");
    for (const file of ["canvas_subject_prompt_v2.py", "source-contract.py", "live-compile.py", "compat.py"]) {
        digest.update(file).update("\0").update(fs.readFileSync(path.join(directory, file))).update("\0");
    }
    const projectRoot = path.resolve(directory, "../..");
    const assetCompilerFiles = [
        "compile_assets.py", "asset_plan.py", "post_hooks.py", "asset_delivery.py",
        "prompt_delivery.py", "reference_bindings.py", "contract_core.py",
        "audit_storyboard_quality.py", "render_delivery_view.py",
    ];
    for (const file of assetCompilerFiles) {
        const target = path.join(projectRoot, ".agents/runtime/acheng-director/scripts", file);
        if (fs.existsSync(target)) digest.update(file).update("\0").update(fs.readFileSync(target)).update("\0");
    }
    const runtimeModule = fileURLToPath(import.meta.url);
    digest.update("acheng-runtime-module").update("\0").update(fs.readFileSync(runtimeModule)).update("\0");
    return { directory, runnerPath: path.join(directory, "live-compile.py"), compilerHash: digest.digest("hex"), compilerHashes: compilerHashesFor(runtimePath, directory) };
}

export function resolveAchengEngine(home = defaultAchengHome()): AchengRuntime {
    const base = path.resolve(home, "skill-runtimes", "acheng-director");
    const state = JSON.parse(fs.readFileSync(path.join(base, "active.json"), "utf8")) as { active: { path: string; runtimeId: string; commit: string; patchVersion: string; version: string } };
    const resolved = resolveAchengRuntime(state.active.runtimeId, home);
    if (path.resolve(state.active.path) !== resolved.path) throw new Error("Acheng 激活路径与运行包不一致");
    const liveCompiler = liveCompilerOverlay(resolved.path);
    const compilerHashes = liveCompiler?.compilerHashes || compilerHashesFor(resolved.path);
    return liveCompiler ? { ...resolved, liveCompiler, compilerHash: liveCompiler.compilerHash, compilerHashes } : { ...resolved, compilerHashes };
}

// 运行时完整性校验的指纹缓存：先用微秒级 stat 比对 mtime/size，全部未变才复用上次完整校验结果；
// 任何文件被升级、替换或篡改（内容改动必然伴随大小或修改时间变化）都会触发重新 sha256 全量复核。
type ResolvedAchekRuntime = { runtimeId: string; commit: string; patchVersion: string; version: string; path: string; skillPath: string; sourceContract: any };
const runtimeVerificationCache = new Map<string, { fingerprint: string; result: ResolvedAchekRuntime }>();
export function resetAchengRuntimeCache() { runtimeVerificationCache.clear(); }

export function resolveAchengRuntime(runtimeId: string, home = defaultAchengHome()): ResolvedAchekRuntime {
    const base = path.resolve(home, "skill-runtimes", "acheng-director");
    if (!/^[a-f0-9]{40}-[a-f0-9]{16}$/.test(runtimeId)) throw new Error("Acheng runtimeId 无效");
    const directory = path.join(base, "versions", runtimeId);
    if (!directory.startsWith(`${path.join(base, "versions")}${path.sep}`)) throw new Error("Acheng 运行版本不在受管理目录");
    const manifestPath = path.join(directory, "canvas-engine.json");
    const manifestStat = fs.statSync(manifestPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { runtimeId: string; commit: string; patchVersion: string; version: string; files: Record<string, string> };
    if (manifest.runtimeId !== runtimeId) throw new Error("Acheng 激活记录与运行版本不一致");
    const fingerprintParts = [`${manifestStat.mtimeMs}:${manifestStat.size}`, ...Object.keys(manifest.files).sort().map(file => {
        const st = fs.statSync(path.resolve(directory, file));
        return `${file}:${st.mtimeMs}:${st.size}`;
    }), `contract:${fs.existsSync(path.join(directory, "canvas-source-contract.json")) ? JSON.stringify(fs.statSync(path.join(directory, "canvas-source-contract.json")).mtimeMs) + ":" + "" : "absent"}`];
    const cacheKey = `${home}\u0000${runtimeId}`;
    const cached = runtimeVerificationCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprintParts.join("\u0000")) return cached.result;
    for (const [file, hash] of Object.entries(manifest.files)) {
        const target = path.resolve(directory, file);
        if (!target.startsWith(`${directory}${path.sep}`) || crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex") !== hash) throw new Error(`Acheng 运行版本已改变：${file}`);
    }
    const contractPath = path.join(directory, "canvas-source-contract.json");
    const sourceContract = fs.existsSync(contractPath) ? JSON.parse(fs.readFileSync(contractPath, "utf8")) : null;
    const resolved: ResolvedAchekRuntime = { runtimeId, commit: manifest.commit, patchVersion: manifest.patchVersion, version: manifest.version, path: directory, skillPath: path.join(directory, "SKILL.md"), sourceContract };
    runtimeVerificationCache.set(cacheKey, { fingerprint: fingerprintParts.join("\u0000"), result: resolved });
    if (runtimeVerificationCache.size >= 16) { const firstKey = runtimeVerificationCache.keys().next().value; if (firstKey) runtimeVerificationCache.delete(firstKey); }
    return resolved;
}

export function getProductionContract(
    runtimeId?: string,
    operationType?: string,
    moduleId?: typeof directorModules[number],
    includeDetails: { requests?: boolean; patchFields?: boolean; sourceContract?: boolean; moduleFile?: string; chunkBytes?: number; cursor?: string } = {},
) {
    const guide = !operationType && !moduleId && !includeDetails.requests && !includeDetails.patchFields && !includeDetails.sourceContract;
    const home = defaultAchengHome();
    let runtime: AchengRuntime | undefined;
    try {
        runtime = resolveAchengEngine(home);
    } catch (error) {
        // Native operation declarations live in TypeScript, not the optional director bundle.
        // Only absence of the active pointer qualifies. Invalid manifests, missing files in
        // a selected version, and failed integrity checks remain errors.
        const missing = error as NodeJS.ErrnoException;
        const pointer = path.join(home, "skill-runtimes", "acheng-director", "active.json");
        if (missing.code !== "ENOENT" || missing.path !== pointer || fs.lstatSync(pointer, { throwIfNoEntry: false })) throw error;
        if (moduleId || includeDetails.moduleFile || includeDetails.sourceContract || !(guide || operationType)) {
            throw Object.assign(new Error("未安装导演运行包，无法读取包内模块或源稿校验合同；可单独查询原生制作操作。", { cause: error }), { code: "ENOENT" });
        }
    }
    const engine = runtime ? { runtimeId: runtime.runtimeId, commit: runtime.commit, patchVersion: runtime.patchVersion, version: runtime.version } : null;
    const noBundle = "未配置导演运行包；仍可查看原生制作操作的参数。";
    if (guide) {
        const operationTypes = activeProductionOperationSchema.options.map(option => option.shape.type.value);
        const modules: Array<{ id: string; enabled?: boolean }> = runtime
            ? JSON.parse(fs.readFileSync(path.join(runtime.path, "data", "module-registry.json"), "utf8")).modules : [];
        const availableModuleIds = directorModules.filter(id => modules.some(module => module.id === id && module.enabled !== false));
        return {
            queryGuide: {
                purpose: "按需查看制作操作的参数，或查看已启用的导演模块。省略查询范围时只返回本指南。",
                operationType: "传 contract.operations[].type 中的精确值，读取单个操作的 schema、示例和前置条件。",
                moduleId: "传 story、assets、shots、performance、effects、model 或 continuity，读取该模块说明。",
                optionalDetails: {
                    includeRequests: "与 operationType 一起传入，读取 edit/publish/compile/generate 请求 schema。",
                    includePatchFields: "与 operationType 一起传入，读取完整 patch_director_source 字段 allowlist。",
                    includeSourceContract: "与 operationType 一起传入，读取完整源稿校验合同。",
                },
                examples: [
                    { operationType: "set_episode_story_beats" },
                    ...(availableModuleIds.includes("shots") ? [{ moduleId: "shots" }] : []),
                    { operationType: "patch_director_source", includePatchFields: true },
                ],
                availableOperationTypes: operationTypes,
                availableModuleIds,
            },
            engine,
            ...(!runtime ? { notice: noBundle } : runtimeId ? { notice: "runtimeId is deprecated and does not select a compiler; this contract uses the locally active Acheng runtime." } : {}),
        };
    }
    if (!runtime) {
        const contract = productionOperationContract(operationType!, includeDetails);
        return { ...contract, engine: null, notice: noBundle,
            contractHash: crypto.createHash("sha256").update(canonicalProduction(contract)).digest("hex"),
            ...(includeDetails.cursor || includeDetails.chunkBytes ? {} : { contractReuse: { sameHashReusable: true,
                guidance: "同一 contractHash 的操作声明可直接复用。" } }) };
    }
    const moduleRegistryPath = path.join(runtime.path, "data", "module-registry.json");
    const moduleRegistry = JSON.parse(fs.readFileSync(moduleRegistryPath, "utf8"));
    const moduleRow = moduleId ? moduleRegistry.modules.find((item: any) => item.id === moduleId) : undefined;
    if (moduleId && !moduleRow) throw new Error(`Active Acheng runtime does not define module ${moduleId}`);
    if (moduleId && moduleRow.enabled === false) throw new Error(`Acheng module is disabled in the active runtime: ${moduleId}`);
    const modulePaths = moduleRow ? [...new Set([moduleRow.entry, ...moduleRow.reads] as string[])] : [];
    const moduleFile = includeDetails.moduleFile;
    if (moduleFile && !modulePaths.includes(moduleFile)) throw new Error(`Unknown module file for ${moduleId}: ${moduleFile}`);
    const moduleFiles = moduleRow ? modulePaths.map((relative: string) => {
        const file = path.resolve(runtime.path, relative);
        if (!file.startsWith(`${path.resolve(runtime.path)}${path.sep}`)) throw new Error("Module resource escaped its runtime");
        const bytes = fs.readFileSync(file);
        const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        return { path: relative, sha256, bytes: bytes.length, characters: bytes.toString("utf8").length, ...(relative === moduleFile ? { content: bytes.toString("utf8") } : {}) };
    }) : undefined;
    let moduleChunk: Record<string, unknown> | undefined;
    if (moduleFile) {
        const selected = moduleFiles!.find((file: any) => file.path === moduleFile)!;
        const value = selected.content as string;
        delete selected.content;
        const bytes = new TextEncoder().encode(value), chunkBytes = Math.min(65536, Math.max(1, Math.floor(includeDetails.chunkBytes || 32768)));
        const selection = JSON.stringify({ runtimeId: runtime.runtimeId, moduleId, moduleFile, sha256: selected.sha256 });
        let offset = 0;
        if (includeDetails.cursor) {
            let cursor: any;
            try { cursor = JSON.parse(decodeURIComponent(includeDetails.cursor)); } catch { throw new Error("INVALID_CURSOR"); }
            if (cursor.selection !== selection) throw new Error("READ_CURSOR_EXPIRED: 运行版本或模块文件已变化，请重新读取模块目录");
            offset = Number(cursor.offset);
            if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("INVALID_CURSOR");
        }
        if (offset > bytes.length || (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80)) throw new Error("INVALID_CURSOR: 非 UTF-8 边界");
        let end = Math.min(bytes.length, offset + chunkBytes);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        if (end === offset && offset < bytes.length) throw new Error("CHUNK_TOO_SMALL: chunkBytes 无法容纳下一个字符");
        moduleChunk = { path: moduleFile, sha256: selected.sha256, bytes: bytes.length, offset,
            text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(offset, end)),
            nextCursor: end < bytes.length ? encodeURIComponent(JSON.stringify({ selection, offset: end })) : null };
    }
    const contract = operationType ? productionOperationContract(operationType, includeDetails) : { contractVersion: productionContractVersion };
    const includeSourceContract = !operationType && !moduleId || includeDetails.sourceContract;
    // 合同按「引擎 + 查询范围」静态，同一 hash 重读没有新信息。回执直接给出身份，
    // 把「同版本已读可复用」从提示词约定变成可核对的回执事实。
    const contractHash = crypto.createHash("sha256").update(JSON.stringify({
        runtimeId: runtime.runtimeId, contractVersion: productionContractVersion,
        operationType: operationType || null, moduleId: moduleId || null,
        moduleFile: includeDetails.moduleFile || null,
        requests: includeDetails.requests ?? null, patchFields: includeDetails.patchFields ?? null,
        sourceContract: includeDetails.sourceContract ?? null,
    })).digest("hex");
    return { contractHash, ...(includeDetails.cursor || includeDetails.chunkBytes ? {}
        : { contractReuse: { sameHashReusable: true, guidance: "同一 contractHash 的合同已完整返回，本会话内直接复用；只有换 operationType/moduleId 或引擎升级后才需要重读。" } }),
        ...contract, engine,
        ...(includeSourceContract ? { sourceContract: runtime.sourceContract, sourceContractNotice: runtime.sourceContract ? undefined : "The active runtime has no machine-readable Canvas source contract; compiler validation remains authoritative." } : {}),
        ...(includeSourceContract ? { ref2vaMaximumWords: runtime.sourceContract ? runtime.sourceContract.ref2vaMaximumWords : 2900 } : {}),
        ...(moduleRow ? { module: { id: moduleRow.id, owns: moduleRow.owns, checks_with: moduleRow.checks_with, check_focus: moduleRow.check_focus,
            files: moduleFiles, ...(moduleChunk ? { fileChunk: moduleChunk } : {}),
            ...(!moduleFile && moduleFiles?.length ? { nextRead: { tool: "production_get_contract", input: { moduleId, moduleFile: moduleFiles[0].path, chunkBytes: 32768 } } } : {}) } } : {}),
        ...(runtimeId ? { notice: "runtimeId is deprecated and does not select a compiler; this contract uses the locally active Acheng runtime." } : {}) };
}

export type AchengRuntime = ReturnType<typeof resolveAchengRuntime> & {
    compilerHash?: string;
    compilerHashes?: AchengCompilerHashes;
    liveCompiler?: { directory: string; runnerPath: string; compilerHash: string; compilerHashes: AchengCompilerHashes };
};
export type AchengSourceValidationScope = { shotIds: string[] };
export function achengEngineIdentity(runtime: AchengRuntime): DirectorEngine {
    return { runtimeId: runtime.runtimeId, commit: runtime.commit, patchVersion: runtime.patchVersion, version: runtime.version,
        ...(runtime.compilerHash ? { compilerHash: runtime.compilerHash } : {}),
        ...(runtime.compilerHashes ? { compilerHashes: runtime.compilerHashes } : {}) };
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
async function runBundledValidator(input: Record<string, unknown>) {
    const identity = bundledSourceValidatorIdentity();
    const payload = JSON.stringify(input);
    const cacheKey = crypto.createHash("sha256").update(identity.manifestHash + ":" + payload).digest("hex");
    let raw = sourceContractResponseCache.get(cacheKey);
    if (!raw) {
        raw = await runAchengPythonAsync(["-I", "-B", "-X", "utf8", path.join(bundledValidatorDirectory, "validate-source.py")], {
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

/** Production v2 source validation is independent of when a compiler receipt was created.
 * Explicit compiler work continues to call the legacy routines below. */
export async function auditProductionContinuity(director: DirectorProduction, targetIds?: string[], diagnosticOnly = false) {
    if (isSubjectPromptAssembly(director.source)) {
        const report = await runBundledValidator({ action: "continuity", source: director.source, target_ids: targetIds });
        return { ...report, validatorRuntimeId: nativeContinuityRuntimeId(report.validatorIdentity), diagnosticOnly };
    }
    return auditAchengContinuity(director, targetIds, diagnosticOnly);
}

/** Each new check records the actual validator. Historical compiler identity is not a validator identity. */
export async function auditAchengContinuity(director: DirectorProduction, targetIds?: string[], diagnosticOnly = false) {
    if (director.sourceValidator && !director.engine) {
        const report = await runBundledValidator({ action: "continuity", source: director.source, target_ids: targetIds });
        return { ...report, validatorRuntimeId: nativeContinuityRuntimeId(report.validatorIdentity), diagnosticOnly };
    }
    const runtime = resolveAchengEngine();
    const response = await runAchengPythonAsync(["-B", "-X", "utf8", path.join(runtime.path, "scripts", "continuity_v2.py")], {
        cwd: runtime.path, windowsHide: true, encoding: "utf8", input: JSON.stringify({ source: director.source, target_ids: targetIds }),
    });
    return { ...JSON.parse(response), validatorRuntimeId: runtime.runtimeId, validatorEngine: achengEngineIdentity(runtime), diagnosticOnly };
}

// 源稿契约校验的响应缓存（按 runtime+payload 哈希）。运行时升级会换 runtimeId，键自动失效；
const sourceContractResponseCache = new Map<string, string>();
export function resetAchengSourceValidationCache() { sourceContractResponseCache.clear(); }


export async function validateProductionSource(director: DirectorProduction, stage: "edit" | "publish" | "generate", scope?: AchengSourceValidationScope): Promise<ProductionDiagnostic[]> {
    if (!isSubjectPromptAssembly(director.source)) return validateAchengSource(director, stage, undefined, scope);
    const source = scope?.shotIds.length ? { ...director.source, _canvas_source_validation_scope: { shotIds: scope.shotIds } } : director.source;
    const response = await runBundledValidator({ source, artifacts: director.artifacts || [], stage });
    return normalizeSourceDiagnostics(director, stage, scope, response.diagnostics);
}

export async function validateAchengSource(director: DirectorProduction, stage: "edit" | "publish" | "generate", runtime?: AchengRuntime, scope?: AchengSourceValidationScope): Promise<ProductionDiagnostic[]> {
    const source = isSubjectPromptAssembly(director.source) && scope?.shotIds.length
        ? { ...director.source, _canvas_source_validation_scope: { shotIds: scope.shotIds } }
        : director.source;
    if (director.sourceValidator && !director.engine && !runtime) return validateProductionSource(director, stage, scope);
    runtime ??= resolveAchengEngine();
    if (!runtime.sourceContract) return [...ref2vaPromptDiagnostics(director, 2900), ...(scope ? [] : continuityBoundaryDiagnostics(director, stage)), { code: "SOURCE_CONTRACT_UNAVAILABLE", path: "director.engine", message: "Active runtime has no source contract; final checks remain with the compiler", severity: "unverified" }];
    const inputJson = JSON.stringify({ source, artifacts: director.artifacts || [], stage });
    const scriptPath = runtime.liveCompiler
        ? path.join(runtime.liveCompiler.directory, "source-contract.py")
        : path.join(runtime.path, "scripts", "canvas_source_contract.py");
    // 内容寻址缓存：同 runtime + 同 payload 的重复校验直接复用，不再每次起 Python 子进程。
    const cacheKey = crypto.createHash("sha256").update(`${runtime.runtimeId}\u0000${scriptPath}\u0000${inputJson}`).digest("hex");
    let response = sourceContractResponseCache.get(cacheKey);
    if (response === undefined) {
        response = await runAchengPythonAsync(["-B", "-X", "utf8", scriptPath], { cwd: runtime.path, windowsHide: true, encoding: "utf8", input: inputJson });
        if (sourceContractResponseCache.size >= 256) sourceContractResponseCache.clear();
        sourceContractResponseCache.set(cacheKey, response);
    }
    return normalizeSourceDiagnostics(director, stage, scope, JSON.parse(response).diagnostics);
}
function normalizeSourceDiagnostics(director: DirectorProduction, stage: "edit" | "publish" | "generate", scope: AchengSourceValidationScope | undefined, sourceDiagnostics: ProductionDiagnostic[]) {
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

export async function assertAchengSource(director: DirectorProduction, stage: "edit" | "publish" | "generate", runtime?: AchengRuntime, scope?: AchengSourceValidationScope) {
    const diagnostics = (await validateAchengSource(director, stage, runtime, scope)).filter(item => diagnosticBlocksAction(item, stage));
    if (diagnostics.length) throw new ProductionValidationError(diagnostics);
}


/** Shared file/Backend check. File checks cannot establish online ownership. */
export async function preflightDirector(raw: unknown, stage: "edit" | "publish" | "generate" = "edit", selectedRuntime?: AchengRuntime, nativeSource = false): Promise<ProductionPreflight> {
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
        if (!selectedRuntime && isSubjectPromptAssembly(director.source) && (nativeSource || director.sourceValidator && !director.engine)) {
            result.sourceValidator = bundledSourceValidatorIdentity();
            diagnostics.push(...await validateProductionSource(director, stage));
        } else {
            const runtime = selectedRuntime || resolveAchengEngine();
            result.engine = achengEngineIdentity(runtime);
            diagnostics.push(...await validateAchengSource(director, stage, runtime));
        }
    }
    catch (error) { diagnostics.push({ code: "ENGINE_UNAVAILABLE", path: "director.engine", message: error instanceof Error ? error.message : String(error), severity: "error" }); }
    diagnostics.push({ code: "ONLINE_CONTEXT_UNVERIFIED", path: "director.assets", message: "Media ownership, approvals, model availability and current revision require Backend preflight", severity: "unverified" });
    result.valid = !diagnostics.some(item => diagnosticBlocksAction(item, stage));
    return result;
}

/** Offline formal-request envelope; missing Backend context stays unverified. */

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
                if (!director) throw new Error("缺少 Acheng 制作稿");
                applyDirectorSourcePatch(director, operation.entity, operation.id, operation.patch);
            } else if (operation.type === "set_director_brief" && director) applyDirectorSourcePatch(director, "brief", undefined, { value: operation.brief });
            else if (operation.type === "set_director_workflow" && director) director.workflow = { ...director.workflow, ...operation.patch };
            else diagnostics.push({ code: "OPERATION_CONTEXT_UNVERIFIED", path: `request.ops.${index}`, message: "This operation requires Backend object/ownership checks", severity: "unverified" });
        } catch (error) { diagnostics.push({ code: "INVALID_OPERATION", path: `request.ops.${index}`, targetId: "id" in operation ? String(operation.id) : undefined, message: error instanceof Error ? error.message : String(error), severity: "error" }); break; }
    }
    if (!diagnostics.some(item => diagnosticBlocksAction(item, input.action)) && director) {
        const checked = await preflightDirector(director, input.action === "edit" ? "edit" : input.action === "publish" ? "publish" : "generate", undefined, input.action !== "generate" || input.request.inputBasis === "canvas");
        diagnostics.push(...checked.diagnostics); result.engine = checked.engine; result.sourceValidator = checked.sourceValidator;
    } else diagnostics.push({ code: "ONLINE_CONTEXT_UNVERIFIED", path: "production", message: "Current production and Backend checks remain unverified", severity: "unverified" });
    result.valid = !diagnostics.some(item => diagnosticBlocksAction(item, input.action));
    return result;
}
