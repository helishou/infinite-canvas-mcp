import fs from "node:fs";
import path from "node:path";

export const DIRECTOR_PROMPT_MODULES = {
    shots: "references/decisions/shots.md",
    performance: "references/decisions/performance.md",
    continuity: "references/decisions/continuity.md",
    assets: "references/decisions/assets.md",
    model: "references/decisions/model.md",
    effects: "references/decisions/effects.md",
} as const;
export type DirectorPromptModule = keyof typeof DIRECTOR_PROMPT_MODULES;
export type DirectorPromptMethods = { modules: Partial<Record<DirectorPromptModule, string>>; missing: DirectorPromptModule[] };

/** Read only the pinned package's known decision guides. The writer selects
 * relevant sections; no orchestration, external process, extra inference or writes. */
export function loadDirectorPromptMethods(workspace: string): DirectorPromptMethods {
    const modules: DirectorPromptMethods["modules"] = {};
    const missing: DirectorPromptModule[] = [];
    const root = path.join(workspace, ".agents", "runtime", "acheng-director");
    for (const [module, relative] of Object.entries(DIRECTOR_PROMPT_MODULES) as [DirectorPromptModule, string][]) {
        try {
            const file = path.join(root, relative);
            const base = fs.realpathSync(root);
            const real = fs.realpathSync(file);
            if (!real.startsWith(base + path.sep) || !fs.statSync(real).isFile()) throw new Error("outside package");
            const raw = fs.readFileSync(real, "utf8").trim();
            if (!raw) throw new Error("empty");
            modules[module] = raw;
        } catch { missing.push(module); }
    }
    return { modules, missing };
}
