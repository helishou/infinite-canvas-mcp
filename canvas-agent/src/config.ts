import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { syncBundledProductionSkills } from "./skills/bundled.js";

export const DEFAULT_PORT = 17371;
export const CONFIG_DIR = process.env.INFINITE_CANVAS_AGENT_CONFIG_DIR
    ? path.resolve(process.env.INFINITE_CANVAS_AGENT_CONFIG_DIR)
    : path.join(os.homedir(), ".infinite-canvas");
export const CONFIG_FILE = path.join(CONFIG_DIR, "canvas-agent.json");
export const VERSION = readPackageVersion();
export const AGENT_PROMPT = fs.readFileSync(new URL("../agent-instructions.md", import.meta.url), "utf8");
const INSTRUCTIONS_DIR = fileURLToPath(new URL("../instructions/", import.meta.url));
const INSTRUCTION_MODULES = ["director-delegation.md", "drama-planning.md", "production-authoring.md", "canvas-operations.md"];
export const AGENT_PROMPT_FULL = AGENT_PROMPT + "\n\n" + INSTRUCTION_MODULES.map(name => fs.readFileSync(path.join(INSTRUCTIONS_DIR, name), "utf8")).join("\n\n");
const initializedWorkspaces = new Set<string>();

export type SiteWorkspaceConfig = { workspacePath: string; activeThreadId?: string; pinnedThreadIds?: string[] };
export type CanvasAgentConfig = { url: string; token: string; origins?: string[]; workspace?: SiteWorkspaceConfig; backendUrl?: string };

/** 读取本地 Canvas Agent 配置，不存在时生成默认配置。 */
export function loadConfig(create = false): CanvasAgentConfig {
    try {
        const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as CanvasAgentConfig;
        if (!config.backendUrl) config.backendUrl = process.env.INFINITE_CANVAS_BACKEND_URL || `http://127.0.0.1:${Number(process.env.INFINITE_CANVAS_BACKEND_PORT) || 17370}`;
        return config;
    } catch {
        const config: CanvasAgentConfig = {
            url: `http://127.0.0.1:${Number(process.env.PORT) || DEFAULT_PORT}`,
            token: crypto.randomBytes(18).toString("hex"),
            backendUrl: process.env.INFINITE_CANVAS_BACKEND_URL || `http://127.0.0.1:${Number(process.env.INFINITE_CANVAS_BACKEND_PORT) || 17370}`,
        };
        if (create) saveConfig(config);
        return config;
    }
}

/** 将 Canvas Agent 配置写入用户配置目录。 */
export function saveConfig(config: CanvasAgentConfig) {
    writeConfigFile(CONFIG_DIR, CONFIG_FILE, config);
}

/** 写入配置并强制目录 0700、文件 0600，包括纠正已有宽松权限。 */
export function writeConfigFile(dir: string, file: string, config: CanvasAgentConfig) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(file, 0o600);
}

/** 确保站点级 Codex 工作空间存在并已初始化。 */
export function ensureSiteWorkspace(config: CanvasAgentConfig, refreshSkills = false) {
    const current = config.workspace;
    if (current?.workspacePath) {
        const workspacePath = resolveWorkspacePath(current.workspacePath);
        initializeWorkspace(workspacePath, refreshSkills);
        return { ...current, workspacePath };
    }
    const workspacePath = path.join(CONFIG_DIR, "codex-workspaces", "site");
    config.workspace = { workspacePath };
    initializeWorkspace(workspacePath, refreshSkills);
    saveConfig(config);
    return { workspacePath };
}

/** 更新站点级 Codex 工作空间配置。 */
export function updateSiteWorkspace(config: CanvasAgentConfig, patch: Partial<SiteWorkspaceConfig>) {
    const current = ensureSiteWorkspace(config);
    const workspacePath = patch.workspacePath ? resolveWorkspacePath(patch.workspacePath) : current.workspacePath;
    const next = { ...current, ...patch, workspacePath };
    config.workspace = { workspacePath: next.workspacePath, activeThreadId: next.activeThreadId, pinnedThreadIds: next.pinnedThreadIds };
    initializeWorkspace(workspacePath);
    saveConfig(config);
    return config.workspace;
}

/** Create the site workspace and synchronize the protected Skill bundles. */
function initializeWorkspace(workspacePath: string, refreshSkills = false) {
    const initialized = initializedWorkspaces.has(workspacePath);
    if (initialized && !refreshSkills) return;
    fs.mkdirSync(workspacePath, { recursive: true });
    if (!initialized) {
        const instructionsFile = path.join(workspacePath, "AGENTS.md");
        const current = fs.existsSync(instructionsFile) ? fs.readFileSync(instructionsFile, "utf8") : "";
        if (!current || current.startsWith("# Infinite Canvas Agent")) fs.writeFileSync(instructionsFile, AGENT_PROMPT);
    }
    const bundle = fileURLToPath(new URL("./bundled-skills/canvas-video-production-sop/", import.meta.url));
    const developmentSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".agents", "runtime", "canvas-video-production-sop");
    syncBundledProductionSkills(workspacePath, fs.existsSync(bundle) ? bundle : developmentSource);
    const targetInstructions = path.join(workspacePath, "instructions");
    fs.mkdirSync(targetInstructions, { recursive: true });
    for (const name of INSTRUCTION_MODULES) fs.copyFileSync(path.join(INSTRUCTIONS_DIR, name), path.join(targetInstructions, name));
    initializedWorkspaces.add(workspacePath);
}

/** 将用户输入的工作空间路径解析为绝对路径。 */
function resolveWorkspacePath(value: string) {
    if (value === "~") return os.homedir();
    if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
    return path.resolve(value);
}

/** 从当前包信息中读取 Canvas Agent 版本号。 */
function readPackageVersion() {
    try {
        const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
        return pkg.version || "0.0.0";
    } catch {
        return "0.0.0";
    }
}
