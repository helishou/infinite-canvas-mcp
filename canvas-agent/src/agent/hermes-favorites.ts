import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import YAML from "yaml";

import { HERMES_CANVAS_PROFILE } from "./hermes-client.js";

/**
 * Hermes 桌面端的「收藏模型」自动导入。
 *
 * 收藏只存一份（Hermes 根目录的 ui-preferences.json，不随 profile 隔离），值是
 * `provider::model` 字符串数组。画布 Hermes 渠道要的是 ACP modelId，两者只差分隔符：
 * 普通 provider 是 `provider:model`，自定义 provider 是 `custom:provider:model`。
 * 但画布用的是独立 profile（infinite-canvas），全局 provider 不会自动带进来，
 * 所以这里同时判断「收藏模型能不能在本 profile 的模型目录里解析」，
 * 解析不了的标成 needs-setup / unavailable，由前端决定是否补齐 provider。
 */

const FAVORITE_KEY = "hermes.desktop.favorite-models";
const PROVIDER_KEY_ENVS = ["key_env", "api_key_env"] as const;

export type HermesFavorite = { favorite: string; provider: string; model: string };
export type HermesFavoriteStatus = "ready" | "needs-setup" | "unavailable";
export type HermesFavoriteItem = HermesFavorite & {
    /** 导入画布渠道时写入的 ACP modelId。 */
    id: string;
    status: HermesFavoriteStatus;
    reason?: "provider-not-in-profile" | "model-not-found" | "provider-not-configured";
};
export type HermesFavoriteReport = {
    profile: string;
    /** Hermes 配置根目录（收藏文件所在目录）。 */
    root: string;
    items: HermesFavoriteItem[];
    /** 收藏引用、但画布 profile 未配置、全局配置里有的 provider。 */
    missingProviders: string[];
};

async function exists(file: string) {
    try {
        await fs.stat(file);
        return true;
    } catch {
        return false;
    }
}

/** Hermes 根目录：优先带 ui-preferences 的那个，其次带 config.yaml 的。 */
export async function hermesRoot(): Promise<string | null> {
    const localAppData = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "hermes") : "";
    const appData = process.env.APPDATA ? path.join(process.env.APPDATA, "hermes") : "";
    const candidates = [process.env.HERMES_HOME, localAppData, appData, path.join(os.homedir(), ".hermes")]
        .map((value) => String(value || "").trim())
        .filter(Boolean);
    let fallback: string | null = null;
    for (const dir of candidates) {
        if (await exists(path.join(dir, "ui-preferences.json"))) return dir;
        if (!fallback && await exists(path.join(dir, "config.yaml"))) fallback = dir;
    }
    return fallback;
}

/** 读收藏模型；值可能是数组，也可能是二次编码的 JSON 字符串（桌面端两种写法都出现过）。 */
export async function readHermesFavorites(): Promise<{ root: string | null; favorites: HermesFavorite[] }> {
    const root = await hermesRoot();
    if (!root) return { root: null, favorites: [] };
    const file = path.join(root, "ui-preferences.json");
    if (!(await exists(file))) return { root, favorites: [] };
    const prefs = JSON.parse(await fs.readFile(file, "utf8")) as { values?: Record<string, unknown> };
    const stored = prefs?.values?.[FAVORITE_KEY];
    let list: unknown = stored;
    if (typeof stored === "string") {
        try {
            list = JSON.parse(stored);
        } catch {
            list = [];
        }
    }
    if (!Array.isArray(list)) return { root, favorites: [] };
    const seen = new Set<string>();
    const favorites: HermesFavorite[] = [];
    for (const value of list) {
        if (typeof value !== "string") continue;
        const at = value.indexOf("::");
        if (at <= 0) continue;
        const provider = value.slice(0, at).trim();
        const model = value.slice(at + 2).trim();
        if (!provider || !model) continue;
        const favorite = `${provider}::${model}`;
        if (seen.has(favorite)) continue;
        seen.add(favorite);
        favorites.push({ favorite, provider, model });
    }
    return { root, favorites };
}

async function providerNames(file: string): Promise<Set<string>> {
    if (!(await exists(file))) return new Set();
    try {
        const doc = YAML.parse(await fs.readFile(file, "utf8")) as { providers?: Record<string, unknown> } | null;
        return new Set(Object.keys(doc?.providers || {}));
    } catch {
        return new Set();
    }
}

/** 把收藏解析成画布可用的 ACP modelId，并标出「profile 缺 provider」而不是简单判失效。 */
export async function resolveHermesFavorites(catalog: string[]): Promise<HermesFavoriteReport> {
    const { root, favorites } = await readHermesFavorites();
    if (!root) throw new Error("找不到 Hermes 配置目录（ui-preferences.json）");
    const profileProviders = await providerNames(path.join(root, "profiles", HERMES_CANVAS_PROFILE, "config.yaml"));
    const rootProviders = await providerNames(path.join(root, "config.yaml"));
    const available = new Set(catalog);
    const items = favorites.map((favorite): HermesFavoriteItem => {
        const candidates = [`${favorite.provider}:${favorite.model}`, `custom:${favorite.provider}:${favorite.model}`];
        const hit = candidates.find((id) => available.has(id));
        if (hit) return { ...favorite, id: hit, status: "ready" };
        if (!profileProviders.has(favorite.provider) && rootProviders.has(favorite.provider)) {
            return { ...favorite, id: candidates[0], status: "needs-setup", reason: "provider-not-in-profile" };
        }
        const reason = profileProviders.has(favorite.provider) || !rootProviders.has(favorite.provider) ? "model-not-found" : "provider-not-configured";
        return { ...favorite, id: candidates[0], status: "unavailable", reason };
    });
    const missingProviders = [...new Set(items.filter((item) => item.status === "needs-setup").map((item) => item.provider))];
    return { profile: HERMES_CANVAS_PROFILE, root, items, missingProviders };
}

function stamp() {
    return new Date().toISOString().replace(/[:.]/g, "-");
}

/** 把全局配置里的自定义 provider 复制进画布 profile，并补上它引用的 .env key。 */
export async function syncHermesProviders(names: string[]): Promise<{ synced: string[]; skipped: string[]; profile: string }> {
    const root = await hermesRoot();
    if (!root) throw new Error("找不到 Hermes 配置目录（config.yaml）");
    const profileDir = path.join(root, "profiles", HERMES_CANVAS_PROFILE);
    const rootConfigPath = path.join(root, "config.yaml");
    const profileConfigPath = path.join(profileDir, "config.yaml");
    if (!(await exists(profileConfigPath))) throw new Error(`画布 profile 配置文件不存在：${profileConfigPath}`);

    const rootDoc = YAML.parseDocument(await fs.readFile(rootConfigPath, "utf8"));
    const profileDoc = YAML.parseDocument(await fs.readFile(profileConfigPath, "utf8"));
    const rootProviders = rootDoc.get("providers") as YAML.YAMLMap | undefined;
    const profileProviders = profileDoc.get("providers") as YAML.YAMLMap | undefined;
    if (!rootProviders || !profileProviders) throw new Error("Hermes 配置缺少 providers 段");

    const rootValues = rootProviders.toJSON() as Record<string, unknown>;
    const synced: string[] = [];
    const skipped: string[] = [];
    const keyEnvs = new Set<string>();
    for (const name of [...new Set(names.map((value) => String(value || "").trim()).filter(Boolean))]) {
        if (!rootValues[name]) throw new Error(`全局 Hermes 配置里没有 provider：${name}`);
        if (profileProviders.has(name)) {
            skipped.push(name);
            continue;
        }
        profileDoc.setIn(["providers", name], rootValues[name]);
        synced.push(name);
        const definition = rootValues[name] as Record<string, unknown>;
        for (const key of PROVIDER_KEY_ENVS) {
            const value = definition?.[key];
            if (typeof value === "string" && value.trim()) keyEnvs.add(value.trim());
        }
    }
    if (!synced.length) return { synced, skipped, profile: HERMES_CANVAS_PROFILE };

    const backupStamp = stamp();
    await fs.copyFile(profileConfigPath, `${profileConfigPath}.bak-canvas-favorites-${backupStamp}`);
    const nextConfig = profileDoc.toString();
    try {
        YAML.parse(nextConfig);
        await fs.writeFile(profileConfigPath, nextConfig, "utf8");
    } catch (error) {
        await fs.copyFile(`${profileConfigPath}.bak-canvas-favorites-${backupStamp}`, profileConfigPath);
        throw error;
    }

    if (keyEnvs.size) await copyEnvKeys(root, profileDir, keyEnvs, backupStamp);
    return { synced, skipped, profile: HERMES_CANVAS_PROFILE };
}

/** provider 的 key_env 指向 .env 变量；profile 有自己的 .env，缺的从根 .env 抄过来。 */
async function copyEnvKeys(root: string, profileDir: string, keys: Set<string>, backupStamp: string) {
    const rootEnvPath = path.join(root, ".env");
    const profileEnvPath = path.join(profileDir, ".env");
    if (!(await exists(rootEnvPath)) || !(await exists(profileEnvPath))) return;
    const rootEnv = await fs.readFile(rootEnvPath, "utf8");
    const profileEnv = await fs.readFile(profileEnvPath, "utf8");
    const missing = new Set(keys);
    for (const line of profileEnv.split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
        if (match) missing.delete(match[1]);
    }
    if (!missing.size) return;
    const lines: string[] = [];
    for (const line of rootEnv.split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
        if (!match || !missing.has(match[1])) continue;
        lines.push(line);
        missing.delete(match[1]);
    }
    if (!lines.length) return;
    await fs.copyFile(profileEnvPath, `${profileEnvPath}.bak-canvas-favorites-${backupStamp}`);
    const separator = profileEnv && !profileEnv.endsWith("\n") ? "\n" : "";
    await fs.appendFile(profileEnvPath, `${separator}\n# 画布 Hermes 收藏导入：从根 .env 补齐的 provider key\n${lines.join("\n")}\n`, "utf8");
}
