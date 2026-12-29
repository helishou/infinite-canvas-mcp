import crypto from "node:crypto";
import fs from "node:fs";
import sharp from "sharp";
import { z } from "zod";
import type { BackendDatabase } from "../db.js";
import { resolveTextProvider, requestOpenAiText } from "../canvas/text-dispatcher.js";
import { resolveExactSharedIdentity, type ExactSource } from "./shared-identity.js";
import { characterPortraitAuthority, readPortraitVisualEvidence, portraitEvidenceKey, type PortraitVisualEvidence } from "./character-portrait-authority.js";

export const portraitInspectionInput = z.object({
    assetId: z.string().trim().min(1).max(256),
    sourceProjectId: z.string().trim().min(1).max(256),
    sourceNodeId: z.string().trim().min(1).max(256),
    storageKey: z.string().trim().min(1).max(256),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    model: z.string().trim().min(1).max(1024),
}).strict();
const observedSchema = z.object({
    face: z.string().max(600), hair: z.string().max(600), clothing: z.string().max(1000),
    accessories: z.string().max(600), body: z.string().max(600), visibility: z.string().trim().min(1).max(600),
    uncertainties: z.array(z.string().max(300)).max(12),
}).strict();

function resolvePortrait(db: BackendDatabase, dramaId: string, input: z.infer<typeof portraitInspectionInput>) {
    const source = resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:input.sourceProjectId},kind:"character",dramaId,
        assetId:input.assetId,sourceProjectId:input.sourceProjectId,sourceNodeId:input.sourceNodeId});
    if (source.status!=="resolved") throw new Error("角色共享源未唯一核实");
    const canonical: ExactSource = source.canonical;
    const node = (db.getCanvasProject(canonical.sourceProjectId)?.nodes as Record<string,any>[] || []).find(row=>row.id===canonical.sourceNodeId);
    if (!node) throw new Error("角色源节点不存在");
    const authority = characterPortraitAuthority(db,node,canonical);
    const portrait = authority.portraits.find(row=>row.storageKey===input.storageKey&&row.sha256===input.sha256);
    if (!portrait) throw Object.assign(new Error("已确认的定妆图已变化或不可用，请刷新"),{code:"PORTRAIT_CHANGED"});
    const media=db.getMediaFile(portrait.storageKey);
    if (!media) throw new Error("定妆图不存在");
    return {canonical,portrait,media};
}
const inFlightByDb = new WeakMap<BackendDatabase,Map<string,Promise<PortraitVisualEvidence>>>();
/** Explicit visual inspection only. Never runs while reading catalogs or submitting video. */
export async function inspectConfirmedPortrait(db:BackendDatabase,dramaId:string,raw:unknown,request=requestOpenAiText) {
    const input=portraitInspectionInput.parse(raw);
    const {canonical,portrait,media}=resolvePortrait(db,dramaId,input);
    const provider=resolveTextProvider(db.getSetting("ai.config"),input.model,{systemPrompt:"You inspect the attached image only. Return strict JSON. Never infer physical traits from an asset name, script or prior text."});
    if (provider.supportsImages!==true || provider.kind==="hermes") throw new Error("请选择明确支持图片输入的视觉文本模型");
    const key=portraitEvidenceKey(canonical,portrait);
    let inFlight=inFlightByDb.get(db);
    if (!inFlight) { inFlight=new Map(); inFlightByDb.set(db,inFlight); }
    if (media.bytes>20*1024*1024) throw new Error("定妆图超过 20 MB");
    const data=fs.readFileSync(media.filePath);
    if (!data.length||data.length>20*1024*1024||crypto.createHash("sha256").update(data).digest("hex")!==portrait.sha256) throw new Error("定妆图实际归档已变化或超过 20 MB");
    const cached=readPortraitVisualEvidence(db,canonical,portrait);
    if (cached) return cached;
    if (inFlight.has(key)) return inFlight.get(key)!;
    const work = (async()=>{
        // Decode genuine pixels before requesting assessment; no filename/old appearance supplied.
        const pixels=await sharp(data,{limitInputPixels:32_000_000}).rotate().resize({width:1536,height:1536,fit:"inside",withoutEnlargement:true}).png().toBuffer();
        const rawResult=await request(provider,
            'Describe only visually present details in this portrait. For each field, use an empty string if not visible. JSON fields: face, hair, clothing, accessories, body, visibility, uncertainties (string array). Distinguish uncertainty or occlusion; never guess. Do not approve or reject identity.',
            [`data:image/png;base64,${pixels.toString("base64")}`],AbortSignal.timeout(90_000));
        const traits=observedSchema.parse(JSON.parse(rawResult.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi,"")));
        const after=resolvePortrait(db,dramaId,input);
        if (after.canonical.assetId!==canonical.assetId||after.canonical.sourceNodeId!==canonical.sourceNodeId||after.canonical.sourceProjectId!==canonical.sourceProjectId) throw new Error("视觉分析期间角色来源已变化");
        if (crypto.createHash("sha256").update(fs.readFileSync(after.media.filePath)).digest("hex")!==portrait.sha256) throw new Error("视觉分析期间图片已变化，未写入证据");
        const evidence:PortraitVisualEvidence={version:1,storageKey:portrait.storageKey,sha256:portrait.sha256,model:provider.id,traits,inspectedAt:new Date().toISOString(),semanticAuthority:"model_observation"};
        const existing=readPortraitVisualEvidence(db,canonical,portrait);
        if (existing) return existing;
        db.setSetting(key,evidence);
        return evidence;
    })();
    inFlight.set(key,work);
    try{return await work;}finally{if(inFlight.get(key)===work)inFlight.delete(key);}
}
