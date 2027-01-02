import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { directorRoleModules, directorWorkInput, type DirectorRole, type DirectorWorkPackage, type DirectorWorkPolicy } from "@basketikun/canvas-agent/agent/work-package";
import { compilationHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";

// Backend 源文件与编译产物到仓库根的相对深度相同（src/drama 与 dist/drama 均上溯三级）。
const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.agents/skills/director-assistant");
const skillEntry = path.join(skillRoot, "SKILL.md");

/** 所有导演角色都必须预载的核心合同文件（缺失即配置错误，直接抛出）。 */
const CORE_FILES = [
    "SKILL.md",
    "references/canvas-project-authoring.md",
    "references/quality-gate.md",
] as const;

/** 按角色预载的方法文件；仅列出 director-assistant 中真实存在的引用。 */
const ROLE_FILES: Record<DirectorRole, readonly string[]> = {
    story: [
        "references/scene-research.md",
        "references/art-direction.md",
        "references/look-vocabulary.md",
        "references/cg-look.md",
    ],
    assets: [
        "references/scene-research.md",
        "references/art-direction.md",
        "references/look-vocabulary.md",
        "references/cg-look.md",
    ],
    shots: [
        "references/film-grammar.md",
        "references/rhythm-camera.md",
        "references/camera-controls.md",
        "references/continuity-ledger.md",
        "references/scene-playbooks.md",
        "references/h3-delivery.md",
    ],
    continuity: [
        "references/continuity-ledger.md",
        "references/acting-performance.md",
    ],
    review: [
        "references/continuity-ledger.md",
        "references/acting-performance.md",
    ],
};

export type LocalDirectorRuntime = {
    runtimeId: string;
    path: string;
    skillPath: string;
    sourceContract: null;
};

/** 本地稳定身份：随 director-assistant 入口内容变化，不解析任何外部运行包。 */
export function directorAssistantRuntimeId(): string {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(skillEntry)).digest("hex").slice(0, 16);
    return `director-assistant-local:${hash}`;
}

function resolveSkillFile(relative: string): string {
    const absolute = path.resolve(skillRoot, relative);
    if (absolute !== skillEntry && !absolute.startsWith(skillRoot + path.sep)) throw new Error("WORK_CONTRACT_PATH_CHANGED");
    return absolute;
}

export function professionalContract(role: DirectorRole) {
    const modules = directorRoleModules[role];
    if (!fs.existsSync(skillEntry)) throw new Error("WORK_CONTRACT_MISSING: director-assistant SKILL.md 不可读");
    // 角色方法文件是增强项：单个引用缺失时跳过，不让技能目录重构直接打断制作；
    // 核心 CORE_FILES 缺失则是安装损坏，必须显式失败。
    const relativeFiles: string[] = [...CORE_FILES];
    for (const relative of ROLE_FILES[role] || []) if (!relativeFiles.includes(relative) && fs.existsSync(path.join(skillRoot, relative))) relativeFiles.push(relative);
    const skillPaths: string[] = [];
    for (const relative of relativeFiles) {
        const file = resolveSkillFile(relative);
        if (!fs.existsSync(file)) {
            if ((CORE_FILES as readonly string[]).includes(relative)) throw new Error(`WORK_CONTRACT_MISSING: 专业合同文件不可读：${relative}`);
            continue;
        }
        skillPaths.push(file);
    }
    const runtimeId = directorAssistantRuntimeId();
    const contractHash = compilationHash({ sourceContract: null, files: skillPaths.map(file => fs.readFileSync(file, "utf8")) });
    return { runtimeId, contractHash, modules, skillPaths };
}

/** 校验工作包内预载文件仍位于 director-assistant 根内且内容哈希未变；返回轻量本地 runtime。 */
export function verifyWorkRuntime(packet: Pick<DirectorWorkPackage, "runtimeId" | "contractHash" | "skillPaths">): LocalDirectorRuntime {
    const root = path.resolve(skillRoot);
    for (const file of packet.skillPaths) {
        const absolute = path.resolve(file);
        if (!absolute.startsWith(root + path.sep) && absolute !== path.join(root, "SKILL.md")) throw new Error("WORK_CONTRACT_PATH_CHANGED");
        if (!fs.existsSync(absolute)) throw new Error("WORK_CONTRACT_CHANGED: 原专业合同文件已缺失");
    }
    const contractHash = compilationHash({ sourceContract: null, files: packet.skillPaths.map(file => fs.readFileSync(file, "utf8")) });
    if (contractHash !== packet.contractHash) throw new Error("WORK_CONTRACT_CHANGED: 原专业合同已变化");
    return { runtimeId: packet.runtimeId, path: root, skillPath: path.join(root, "SKILL.md"), sourceContract: null };
}

/** Mandatory professional modules enter the request deterministically; references remain on-demand. */
export function loadWorkContract(packet: Pick<DirectorWorkPackage, "runtimeId" | "contractHash" | "skillPaths">) {
    const runtime = verifyWorkRuntime(packet);
    const text = packet.skillPaths.map(file => `\n--- 已核验并预载的专业文件 ${file} ---\n${fs.readFileSync(file, "utf8")}`).join("\n");
    return { runtime, text };
}

export function productionWorkPackage(owner: DirectorWorkPackage["owner"], projectId: string, revision: number, director: DirectorProduction, role: DirectorRole, scope?: DirectorWorkPackage["scope"], policy?: DirectorWorkPolicy): DirectorWorkPackage {
    const professional = professionalContract(role);
    const input = directorWorkInput(director, scope);
    input.director.workflow = {}; input.director.artifacts = [];
    return { schemaVersion: 1, owner, projectId, revision, sourceHash: director.sourceHash, inputHash: input.inputHash, scope, ...professional, director: input.director, ...(policy ? { policy } : {}) };
}
