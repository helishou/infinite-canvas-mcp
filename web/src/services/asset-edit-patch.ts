/** Only edit fields the caller changed relative to the snapshot they edited.
 * Never derive write intent from the entire browser-side library. */
const editable = ["kind","title","data","coverUrl","tags","folderId","dramaId","note","source","metadata"] as const;
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).filter(([,value])=>value!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key,canonical(value)]))
    : v;
export function assetEditPatch(base: Record<string, unknown>, requested: Record<string,unknown>) {
    const patch:Record<string,unknown>={}, expectedFields:Record<string,unknown>={};
    for(const key of editable) {
        if(!Object.hasOwn(requested,key)) continue;
        const next=requested[key] ?? null, previous=base[key] ?? null;
        if(JSON.stringify(canonical(next))===JSON.stringify(canonical(previous)))continue;
        patch[key]=next;expectedFields[key]=previous;
    }
    return {patch,expectedFields};
}
