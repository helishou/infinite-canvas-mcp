/** Read-only coverage of structured Shot demands. Display names are evidence to
 * investigate, never a basis for merging distinct shared identities. */
export type Kind = "character" | "scene" | "prop";
type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(v => v && typeof v === "object") : [];
const str = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const normalize = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase();
const kindOf = (row: Row): Kind | undefined => {
    const kind = row.kind || row.asset_kind;
    return ["character", "scene", "prop"].includes(kind) ? kind : undefined;
};
const idOf = (row: Row) => str(row.id || row.asset_id);
const nameOf = (row: Row) => str(row.asset_name || row.name || row.scene_name || row.characterName || row.location);
const refs = (value: unknown): string[] => Array.isArray(value) ? value.map(v => str(typeof v === "object" && v ? v.id || v.character_id || v.name : v)).filter(Boolean) : [];
export type AssetDemand = { kind: Kind; name: string; entityId?: string; assetId?: string; shotIds: string[]; status: "registered" | "missing" | "ambiguous" | "unresolved"; shared: boolean };
export function assetCoverage(source: Row = {}, shotInputs: Row = {}): AssetDemand[] {
    const plans = rows(source.asset_plan);
    const cards = rows(source.asset_cards);
    const registries: Record<Kind, Row[]> = { character: rows(source.character_registry), scene: rows(source.scene_registry), prop: [] };
    const subjects = new Map(rows(source.subject_registry).map(s => [str(s.id), s]));
    const out = new Map<string, AssetDemand>();
    const add = (kind: Kind, key: string, shotId: string, explicitId = false) => {
        if (!key || (kind === "character" && ["旁白", "画外音", "narrator"].includes(normalize(key)))) return;
        const registry = registries[kind];
        const names = (r: Row) => [nameOf(r), ...refs(r.aliases), ...refs(r.alias), ...refs(r.identity?.aliasNames)].map(normalize);
        const byId = registry.filter(r => idOf(r) === key);
        const reg = byId.length ? byId : explicitId ? [] : registry.filter(r => names(r).includes(normalize(key)));
        const kindPlans = plans.filter(p => kindOf(p) === kind || !kindOf(p) && reg.length === 1 && (str(p.entity_id) === idOf(reg[0]) || nameOf(p) === nameOf(reg[0])));
        const direct = kindPlans.filter(p => idOf(p) === key || str(p.entity_id) === key || reg.length === 1 && (str(p.entity_id) === idOf(reg[0]) || !kindOf(p) && nameOf(p) === nameOf(reg[0])));
        const matches = direct.length ? direct : explicitId || reg.length ? [] : kindPlans.filter(p => names(p).includes(normalize(key)));
        const plan = matches.length === 1 ? matches[0] : undefined;
        const entityId = reg.length === 1 ? idOf(reg[0]) : str(plan?.entity_id);
        const assetId = plan && idOf(plan);
        const name = (reg.length === 1 ? nameOf(reg[0]) : "") || (plan ? nameOf(plan) : "") || key;
        const status = reg.length > 1 || matches.length > 1 ? "ambiguous" : plan && cards.some(c => idOf(c) === assetId && kindOf(c) === kind) ? "registered" : plan || reg.length || !explicitId ? "missing" : "unresolved";
        const identity = JSON.stringify([kind, entityId || assetId || (explicitId ? key : normalize(key)), status]);
        const demand = out.get(identity) || { kind, name, ...(entityId ? { entityId } : {}), ...(assetId ? { assetId } : {}), shotIds: [], status, shared: !!plan?.sharedSource };
        if (shotId && !demand.shotIds.includes(shotId)) demand.shotIds.push(shotId);
        out.set(identity, demand);
    };
    for (const shot of rows(source.shots)) {
        const id = str(shot.id), inputs = shotInputs[id] || {};
        for (const character of refs(shot.characters)) add("character", character, id, true);
        for (const character of refs(shot.offscreen_character_ids)) add("character", character, id, true);
        for (const character of refs(shot.hermesCharacterNames)) add("character", character, id);
        for (const usage of rows(shot.subject_usages)) {
            const subject = subjects.get(str(usage.subjectId));
            const kind = subject && kindOf(subject);
            if (kind) add(kind, str(subject.entityRef?.id), id, true);
        }
        // Prefer a concrete per-shot scene; a script occurrence is not a location.
        const scene = str(inputs.sceneAssetId || shot.scene_id);
        if (scene && (registryHasScene(scene) || !str(shot.hermesSceneName) && !str(shot.scene))) add("scene", scene, id, true);
        if (str(shot.hermesSceneName || shot.scene)) add("scene", str(shot.hermesSceneName || shot.scene), id);
        for (const asset of refs(inputs.assetIds)) {
            const plan = plans.find(p => idOf(p) === asset);
            add(plan && kindOf(plan) || "prop", asset, id, true);
        }
        for (const prop of refs(shot.hermesPropNames)) add("prop", prop, id);
        for (const dialogue of [...rows(shot.dialogues), ...(str(shot.speaker) ? [{ speaker: shot.speaker }] : [])]) {
            add("character", str(dialogue.speaker), id);
        }
    }
    function registryHasScene(id: string) { return registries.scene.some(r => idOf(r) === id) || plans.some(p => kindOf(p) === "scene" && (idOf(p) === id || str(p.entity_id) === id)); }
    // Include explicitly registered assets even when the Shot list is not yet authored.
    for (const kind of ["character", "scene", "prop"] as const) {
        for (const plan of plans.filter(p => kindOf(p) === kind)) add(kind, idOf(plan), "", true);
    }
    return [...out.values()];
}
