import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setEngineDirs } from "./engine-contract/dirs.js";

export const DEFAULT_PORT = 17370;
const DEFAULT_ORIGINS = ["http://127.0.0.1:3001", "http://localhost:3001"];
/** Root config 文件路径（固定在用户目录，与 DATA_DIR 解耦）。 */
export const ROOT_CONFIG_FILE = path.join(os.homedir(), ".infinite-canvas-root.json");
export type RootConfig = { dataDir?: string; mediaDir?: string };

function readRootConfig(): RootConfig {
    try { return JSON.parse(fs.readFileSync(ROOT_CONFIG_FILE, "utf8")) as RootConfig; } catch { return {}; }
}
/** 数据目录优先级：环境变量 > root config > 默认 `~/.infinite-canvas`。 */
function resolveDataDir(): string {
    if (process.env.INFINITE_CANVAS_DATA_DIR) return path.resolve(process.env.INFINITE_CANVAS_DATA_DIR);
    const root = readRootConfig();
    if (root.dataDir) return path.resolve(root.dataDir);
    return path.join(os.homedir(), ".infinite-canvas");
}
function resolveMediaDir(): string {
    if (process.env.INFINITE_CANVAS_MEDIA_DIR) return path.resolve(process.env.INFINITE_CANVAS_MEDIA_DIR);
    // An explicitly selected deployment must not inherit another installation's media directory.
    if (process.env.INFINITE_CANVAS_DATA_DIR) return path.join(DATA_DIR, "runtime-media");
    const root = readRootConfig();
    return root.mediaDir ? path.resolve(root.mediaDir) : path.join(DATA_DIR, "runtime-media");
}
export const DATA_DIR = resolveDataDir();
export const CONFIG_FILE = path.join(DATA_DIR, "backend.json");
export const DB_FILE = path.join(DATA_DIR, "runtime.sqlite");
export const MEDIA_DIR = resolveMediaDir();
export const LOGS_DIR = path.join(DATA_DIR, "logs");
export const WORKERS_DIR = path.join(DATA_DIR, "workers");
/** 旧版前端设置文件，仅用于启动时一次性迁入 SQLite。 */
export const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

export type FrontendSettings = {
    [key: `homePinnedProject:${string}`]: boolean | undefined;
    /** 导演运行时渠道：hermes(acp) 或 codex(原生)。设置页只管切这个，模型由对话面板决定。 */
    agentEngine?: "hermes" | "codex";
    /** 每个渠道上次选用的模型，作为该渠道新对话的初始模型。 */
    agentModelByEngine?: Partial<Record<"hermes" | "codex", string>>;
    agentModel?: string;
    agentReasoningEffort?: string;
    agentPermissionMode?: string;
    agentPanelWidth?: number;
    canvasSidePanelWidth?: number;
    canvasSidePanelOpen?: boolean;
    canvasSidePanelNodeView?: "list" | "grid";
    locale?: string;
    imageQuickTools?: Record<string, unknown>;
};

export function loadFrontendSettings(): FrontendSettings {
    try {
        return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    } catch { return {}; }
}

export type BackendConfig = {
    url: string;
    token: string;
    origins?: string[];
    port?: number;
    /** 仅可信局域网显式设为 0.0.0.0；默认不对其他设备开放。 */
    listenHost?: "127.0.0.1" | "0.0.0.0";
    /** 媒体工具（ffmpeg / ffprobe）所在目录；不在 PATH 时必须配这个，否则视频规格无法核验。 */
    mediaTools?: { ffmpegDir?: string };
};

/**
 * backend.json 里配置的媒体工具目录。
 * 单独导出而不写 process.env：环境变量是部署方的显式选择，配置文件的默认值不应覆盖它。
 */
export const MEDIA_TOOLS_DIR = (() => {
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Partial<BackendConfig>;
        return String(raw.mediaTools?.ffmpegDir || "").trim();
    } catch {
        return "";
    }
})();

// 画布部署目录注入执行引擎：所有 backend 入口（服务、测试、维护脚本）经 config 统一生效。
setEngineDirs({ dataDir: DATA_DIR, mediaDir: MEDIA_DIR, mediaToolsDir: MEDIA_TOOLS_DIR });

export type ResolvedConfig = Required<Pick<BackendConfig, "url" | "token">> & { port: number; origins: string[]; listenHost?: BackendConfig["listenHost"]; requireNetworkToken?: boolean };

/** Deployment overrides take precedence over file and SQLite network settings. */
export function applyNetworkEnvironment(config: ResolvedConfig, env: NodeJS.ProcessEnv = process.env) {
    const host = env.INFINITE_CANVAS_LISTEN_HOST?.trim();
    if (host) {
        if (host !== "127.0.0.1" && host !== "0.0.0.0") throw new Error("INFINITE_CANVAS_LISTEN_HOST must be 127.0.0.1 or 0.0.0.0");
        config.listenHost = host;
    }
    const requireToken = env.INFINITE_CANVAS_REQUIRE_NETWORK_TOKEN?.trim();
    if (requireToken) {
        if (requireToken !== "0" && requireToken !== "1") throw new Error("INFINITE_CANVAS_REQUIRE_NETWORK_TOKEN must be 0 or 1");
        config.requireNetworkToken = requireToken === "1";
    }
    const origins = env.INFINITE_CANVAS_ORIGINS?.trim();
    if (origins) {
        config.origins = [...new Set(origins.split(",").map((value) => {
            const url = new URL(value.trim());
            if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
                throw new Error("INFINITE_CANVAS_ORIGINS must contain comma-separated HTTP(S) origins without paths or credentials");
            }
            return url.origin;
        }))];
    }
}

/** 读取 backend.json，不存在时生成默认配置。 */
export function loadConfig(create = false): ResolvedConfig {
    let raw: Partial<BackendConfig> = {};
    let staleToken = "";
    try {
        raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Partial<BackendConfig>;
    } catch {
        // 文件缺失（首次运行）或内容损坏（并发写/进程被杀的瞬态）。
        // 损坏时尽力从残留文本里救回旧密钥，保证「一旦生成的密钥不随重启更换」。
        try {
            const text = fs.readFileSync(CONFIG_FILE, "utf8");
            const m = /"token"\s*:\s*"([A-Fa-f0-9]{16,})"/.exec(text) ?? /\b[A-Fa-f0-9]{36}\b/.exec(text);
            staleToken = m ? m[1] : "";
        } catch { /* 真的不存在 */ }
    }
    const port = Number(process.env.PORT) || raw.port || DEFAULT_PORT;
    const url = process.env.PORT ? `http://127.0.0.1:${port}` : raw.url || `http://127.0.0.1:${port}`;
    const token = process.env.INFINITE_CANVAS_BACKEND_TOKEN || raw.token || staleToken || crypto.randomBytes(18).toString("hex");
    const configuredOrigins = Array.isArray(raw.origins) ? raw.origins.filter((origin) => origin && origin !== "*") : [];
    const config: ResolvedConfig = { url, token, port, listenHost: raw.listenHost === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1", origins: configuredOrigins.length ? configuredOrigins : DEFAULT_ORIGINS };
    applyNetworkEnvironment(config);
    // 只补全缺失字段；文件完好就不碰它，杜绝无谓的重写窗口。
    if (create && (!raw.token || !raw.url || !Array.isArray(raw.origins))) saveConfig(config);
    return config;
}

/** 写入 backend.json，目录 0700 文件 0600。原子替换：先写临时文件再 rename，进程中途被杀也不会留下残缺 JSON。 */
export function saveConfig(config: ResolvedConfig) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
    // 先合并磁盘上的现有内容：只回写已知字段会把用户自己加的配置（mediaTools 等）静默删掉。
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>; } catch { /* 首次写入或文件损坏，按空对象处理 */ }
    const merged = {
        ...existing,
        url: config.url,
        token: config.token,
        port: config.port,
        origins: config.origins,
        listenHost: config.listenHost || "127.0.0.1",
    };
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_FILE);
    fs.chmodSync(DATA_DIR, 0o700);
    fs.chmodSync(CONFIG_FILE, 0o600);
}

/** 读取 root config（dataDir 等全局选项）。 */
export function loadRootConfig(): RootConfig { return readRootConfig(); }

/** 写入 root config。 */
export function saveRootConfig(cfg: RootConfig) {
    const dir = path.dirname(ROOT_CONFIG_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(ROOT_CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

/** 确保所有数据目录存在。 */
export function ensureDataDirs() {
    for (const dir of [DATA_DIR, MEDIA_DIR, LOGS_DIR, WORKERS_DIR]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
}
