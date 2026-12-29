import fs from "node:fs";
import crypto from "node:crypto";
import type { BackendDatabase } from "../db.js";

type Row = Record<string, any>;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

type PortraitSource = {dramaId:string;sourceProjectId:string;sourceNodeId:string};
export type PortraitVisualEvidence = {
    version:1; storageKey:string;sha256:string;model:string;inspectedAt:string;semanticAuthority:"model_observation";
    traits:{face:string;hair:string;clothing:string;accessories:string;body:string;visibility:string;uncertainties:string[]};
};
export function portraitEvidenceKey(source:PortraitSource,portrait:{storageKey:string;sha256:string}) {
    return "portrait-visual-evidence:v1:"+crypto.createHash("sha256").update(JSON.stringify([source.dramaId,source.sourceProjectId,source.sourceNodeId,portrait.storageKey,portrait.sha256])).digest("hex");
}
export function readPortraitVisualEvidence(db:BackendDatabase,source:PortraitSource,portrait:{storageKey:string;sha256:string}) {
    const value=db.getSetting(portraitEvidenceKey(source,portrait)) as PortraitVisualEvidence|undefined;
    return value?.version===1&&value.storageKey===portrait.storageKey&&value.sha256===portrait.sha256&&value.semanticAuthority==="model_observation"&&value.traits?value:undefined;
}

export type CharacterPortraitAuthority = {
    status: "confirmed" | "unconfirmed";
    portraits: Array<{ storageKey: string; sha256: string; resultId?: string; outfit?: string; primary: boolean; confirmation: "locked" | "reviewed" }>;
    primaryStorageKey?: string;
    // Model observation is optional; no visual attributes inferred from filename, prompt, or old prose.
    visualAnalysis: "unknown" | "observed";
    visualEvidence?: PortraitVisualEvidence;
};

/** A character lock is a user's choice of image, not evidence that an image
 * was analysed. Resolve only current images on the exact canonical node;
 * historical approval can confirm matching bytes, not a replaced image. */
export function characterPortraitAuthority(db: BackendDatabase, node: Row, source: {dramaId:string; sourceProjectId:string; sourceNodeId:string}): CharacterPortraitAuthority {
    const portraits: CharacterPortraitAuthority["portraits"] = [];
    if (node.type !== "character" || node.id !== source.sourceNodeId) return {status:"unconfirmed", portraits, visualAnalysis:"unknown"};
    const images = Array.isArray(node.metadata?.characterImages) ? node.metadata.characterImages as Row[] : [];
    const requested = Number(node.metadata?.characterPrimaryIndex || 0);
    const primary = Number.isFinite(requested) ? Math.max(0,Math.min(Math.trunc(requested),images.length-1)) : 0;
    const reviewed = db.db.prepare("SELECT storage_key,sha256 FROM drama_asset_versions WHERE drama_id=? AND source_project_id=? AND source_node_id=? AND evidence<>''")
        .all(source.dramaId,source.sourceProjectId,source.sourceNodeId);
    for (const [index,image] of images.entries()) {
        const storageKey = text(image?.storageKey);
        if (!storageKey || image.locked === false) continue;
        const media = db.getMediaFile(storageKey);
        if (!media?.sha256 || !media.mimeType?.startsWith("image/") || !fs.existsSync(media.filePath)) continue;
        const confirmation = image.locked === true ? "locked" : reviewed.some(r=>r.storage_key===storageKey && r.sha256===media.sha256) ? "reviewed" : undefined;
        if (!confirmation) continue;
        portraits.push({storageKey,sha256:media.sha256,...(text(image.id)?{resultId:text(image.id)}:{}),
            ...(text(image.outfit)?{outfit:text(image.outfit)}:{}), primary:index===primary, confirmation});
    }
    const primaryPortrait = portraits.find(p=>p.primary);
    const visualEvidence=primaryPortrait?readPortraitVisualEvidence(db,source,primaryPortrait):undefined;
    return {status:primaryPortrait?"confirmed":"unconfirmed",portraits,
        ...(primaryPortrait?{primaryStorageKey:primaryPortrait.storageKey}:{}),visualAnalysis:visualEvidence?"observed":"unknown",
        ...(visualEvidence?{visualEvidence}:{})};
}

/** Even unavailable locked media is protected from automatic prose writeback.
 * Explicit node edits and unlocking remain the existing user's authority. */
export function hasLockedCharacterPortrait(node: Row | undefined): boolean {
    return node?.type === "character" && Array.isArray(node.metadata?.characterImages) &&
        node!.metadata.characterImages.some((image:Row)=>image?.locked===true && Boolean(text(image.storageKey)||text(image.url)));
}
