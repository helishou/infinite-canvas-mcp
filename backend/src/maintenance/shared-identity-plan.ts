/** Offline catalog proof. No BackendDatabase: opening that class may migrate/start workers. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { decodeStoredJson } from "../json-storage.js";

type Row = Record<string, any>;
export const query = (db: DatabaseSync, sql: string, ...params: string[]) => db.prepare(sql).all(...params) as Row[];
export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export function fileHash(file: string) {
    const hash = createHash("sha256"), fd = fs.openSync(file, "r"), buf = Buffer.alloc(65536);
    try { for (let n; (n = fs.readSync(fd, buf)) > 0;) hash.update(buf.subarray(0,n)); } finally { fs.closeSync(fd); }
    return hash.digest("hex");
}
const obj = (x: unknown): Row => x && typeof x === "object" && !Array.isArray(x) ? x as Row : {};
const str = (x: unknown) => typeof x === "string" ? x : "";
const esc = (s: string) => s.replaceAll("~","~0").replaceAll("/","~1");
const sorted = (a: string[]) => [...new Set(a)].sort();
function walk(x: any, cb: (s: string, key: string, at: string, container: Row) => void, at = "") {
    if (!x || typeof x !== "object") return;
    for (const [key,v] of Object.entries(x)) {
        const p = at + "/" + esc(key);
        if (typeof v === "string") cb(v, key, p, x);
        else if (v && typeof v === "object") walk(v,cb,p);
    }
}
const us = (s: unknown) => typeof s === "string" && !!s.trim();
const tables = (db: DatabaseSync, table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
const entityKinds = new Set(["character","prop","scene"]);
type Media = { storageKey: string; sha256?: string; mime?: string; verified: boolean; reason?: string };
type Ref = { table:string; row:string; field:string; path:string; value:string; status:"live"|"frozen"; matches:"asset"|"node"|"both"; needsContext?:true };
type Group = { nodeId:string; kind:string; assetIds:string[]; level:"A"|"B"|"C"|"D"|"E"; reason:string; canonicalId?:string; canonicalNodeId?:string;
    sources: Array<{directoryId:string; declaredAssetId:string; projectId:string; nodeId:string; dramaId:string}>;
    media:Media[]; references:Ref[]; revision?:number; pending?:string; suggestions?:Array<{ref:Ref;to:string}> };
type Op = { type:"canonical"|"asset-alias"|"node-alias"; kind:string; assetId:string; nodeId:string; canonicalId:string };
export type Plan = ReturnType<typeof makePlan>;
const sameAddress = (s: Row, owner:string, project:string, node:string) => s.dramaId === owner && s.sourceProjectId === project && s.sourceNodeId === node;
function mediaFor(db: DatabaseSync, n:Row, mediaRoot:string|undefined, cache:Map<string, Media>): Media[] {
    const keys:string[] = [];
    walk(n.metadata,(value,key) => { if (key==="storageKey" && us(value)) keys.push(value); });
    return sorted(keys).map(storageKey => {
        if (cache.has(storageKey)) return cache.get(storageKey)!;
        const m = db.prepare("SELECT file_path, sha256, mime_type,file_size FROM media_files WHERE storage_key=?").get(storageKey);
        const info: Media = {storageKey,verified:false};
        if (!m) info.reason="missing media record";
        else {
            info.mime = str(m.mime_type); info.sha256 = str(m.sha256);
            if (!mediaRoot) info.reason="supply a media root to verify archived bytes";
            else try {
                const full=fs.realpathSync(String(m.file_path)), rel=path.relative(mediaRoot,full);
                if (!rel || rel === ".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel)) throw new Error("outside permitted media root");
                const stat=fs.statSync(full);
                if (!stat.isFile() || !info.mime || stat.size !== m.file_size || !/^[0-9a-f]{64}$/.test(info.sha256)) throw new Error("missing media evidence");
                if (fileHash(full)!==info.sha256) throw new Error("bytes differ from media receipt");
                info.verified=true;
            } catch { info.reason="file missing, outside media root, or digest/size unverified"; }
        }
        cache.set(storageKey,info);
        return info;
    });
}
/** All current draft/archived, frozen submission, and live canvas JSON locations with a
 * typed exact address. Never replace arbitrary strings or treat names as identity. */
function inspectReferences(db: DatabaseSync, project:string, byNode:Map<string,Group>, byAsset:Map<string,Group>) {
    const issues:string[]=[];
    const archived=new Set(query(db,"SELECT project_id AS id FROM canvas_productions WHERE archived_at IS NOT NULL UNION SELECT e.canvas_id AS id FROM episode_productions p JOIN drama_episodes e ON e.id=p.episode_id WHERE p.archived_at IS NOT NULL AND e.canvas_id IS NOT NULL").map(r=>r.id));
    function account(table:string, row:string, field:string, value:unknown, status:Ref["status"], defaultProject?:string) {
        if (value === null || value === undefined) return;
        let doc:any;
        try { doc=decodeStoredJson(value); } catch {issues.push(table+":"+row+":"+field+": unrecognized JSON");return;}
        walk(doc,(v,key,p,parent)=>{
            const typedNode=["sourceNodeId","nodeId","fromNodeId","toNodeId","node_id","targetNodeId","node","source","target","id"].includes(key);
            const typedAsset=["assetId","asset_id","sharedLibraryAssetId","productionAssetId","characterAssetId","sceneAssetId","propAssetId","id"].includes(key);
            const g1=typedAsset ? byAsset.get(v):undefined, g2=typedNode ? byNode.get(v):undefined;
            // Director assetId is often a *local* key. A coincident global catalog string is
            // not permission to redirect a picture binding or a different owner's subject.
            const exactAsset=Boolean(g1 && parent.sourceProjectId===project && g1.sources.some(s=>s.dramaId===parent.dramaId && s.nodeId===parent.sourceNodeId && s.directoryId===v));
            const domainQualified=exactAsset || key==="sharedLibraryAssetId"&&defaultProject===project;
            if (g1) g1.references.push({table,row,field,path:p,value:v,status,matches:g1===g2?"both":"asset",...(!domainQualified||g1===g2?{needsContext:true as const}:{})});
            if (g2 && g1!==g2) {
                const pid=parent.sourceProjectId ?? parent.projectId ?? defaultProject;
                if (pid && pid!==project) return;
                g2.references.push({table,row,field,path:p,value:v,status,matches:"node",...(!pid||key==="id"||key==="node"?{needsContext:true as const}:{})});
            }
        });
    }
    for (const t of ["canvas","episode","scene"]) {
        const id=t==="canvas"?"project_id":t+"_id";
        const ps=t+"_productions";
        for (const r of db.prepare("SELECT * FROM "+ps+" ORDER BY "+id).iterate()) {
            const key=String(r[id]), pid=t==="canvas"?key:undefined;
            account(ps,key,"draft_json",r.draft_json,r.archived_at?"frozen":"live",pid);
            account(ps,key,"published_json",r.published_json,"frozen",pid);
        }
        for (const suffix of ["versions","operations","batches","runs"]) {
            const table=t+"_production_"+suffix;
            for (const r of db.prepare("SELECT * FROM "+table+" ORDER BY rowid").iterate()) {
                const key=[r[id],r.operation_id??r.run_id??r.version].join("/");
                for (const [field,v] of Object.entries(r)) if (field.endsWith("_json")) account(table,key,field,v,"frozen",t==="canvas"?String(r[id]):undefined);
            }
        }
    }
    for (const [table,key,cols,status] of [
        ["canvas_nodes","node_id",["node_json"],"live"], ["canvas_connections","ordinal",["connection_json"],"live"],
        ["production_layout_plans","project_id",["plan_json"],"live"], ["tasks","id",["input_json","params_json","result_json"],"frozen"],
        ["production_task_bindings","task_id",["targets_json"],"frozen"], ["production_scene_archives","archive_id",["snapshot_json"],"frozen"],
        ["generation_logs","id",["references_json","params_json","outputs_json"],"frozen"],
        ["drama_asset_versions","id",["snapshot_json"],"frozen"]
    ] as const) for (const r of db.prepare("SELECT * FROM "+table+" ORDER BY rowid").iterate()) {
        const rowKey=(table==="canvas_nodes"||table==="canvas_connections"?r.project_id+"/":"")+String(r[key]);
        for (const col of cols) account(table,rowKey,col,r[col],archived.has(r.project_id)?"frozen":status,str(r.project_id)||undefined);
        if (table==="drama_asset_versions"||table==="production_task_bindings") {
            const nid=str(r.source_node_id??r.node_id), aid=str(r.asset_id);
            if ((r.source_project_id??r.project_id)===project && byNode.has(nid)) byNode.get(nid)!.references.push({table,row:rowKey,field:table==="drama_asset_versions"?"source_node_id":"node_id",path:"",value:nid,status,matches:"node"});
            if (aid && byAsset.has(aid)) byAsset.get(aid)!.references.push({table,row:rowKey,field:"asset_id",path:"",value:aid,status,matches:"asset"});
        }
    }
    for (const r of query(db,"SELECT * FROM production_clip_source_dependencies WHERE source_project_id=? ORDER BY owner_kind,owner_id,segment_id,binding_id",project)) {
        const row=[r.owner_kind,r.owner_id,r.segment_id,r.binding_id].join("/");
        for (const [field,map,matches] of [["asset_id",byAsset,"asset"],["source_node_id",byNode,"node"]] as const)
            map.get(r[field])?.references.push({table:"production_clip_source_dependencies",row,field,path:"",value:r[field],status:"live",matches});
    }
    for(const [table,id,cols,status] of [
        ["shared_library_receipts","operation_id",["receipt_json"],"frozen"],["task_events","id",["payload_json"],"frozen"],
        ["canvas_collaboration_checkpoints","project_id",["data_json"],"frozen"],["canvas_operation_batches","operation_id",["operations_json","results_json"],"frozen"],
        ["director_source_migrations","operation_id",["before_snapshot_json","after_snapshot_json"],"frozen"],["production_source_lifecycle_events","operation_id",["snapshot_json"],"frozen"],
        ["drama_operation_receipts","operation_id",["receipt_json"],"frozen"],["production_preparations","operation_id",["bindings_json","receipt_json","layout_plan_json","layout_receipt_json"],"frozen"],
        ["production_clip_refresh_jobs","operation_id",["job_json"],"frozen"],["drama_pipeline_jobs","id",["payload_json","attempts_json"],"frozen"]
    ] as const) {
        if(!tables(db,table)) continue;
        for(const r of db.prepare("SELECT * FROM "+table+" ORDER BY rowid").iterate()) for(const col of cols)
            account(table,String(r[id]??r.event_id??r.owner_id),col,r[col],status,str(r.project_id)||undefined);
    }
    return issues;
}
function content(n:Row):unknown {
    // Ignore layout and the formal relationship fields, never ignore shape/look/picture/text content.
    const m={...obj(n.metadata)};for(const k of ["productionEntity","productionAssetId","sharedLibraryAssetId","productionLayoutUnitId","productionLayoutBounds"]) delete m[k];
    const walkSorted=(v:any):any=>Array.isArray(v)?v.map(walkSorted):v && typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,walkSorted(v[k])])):v;
    return walkSorted({type:n.type,title:n.title,metadata:m});
}
export function makePlan(db:DatabaseSync, dramaId:string, mediaRoot?:string, includeProjections=false) {
    const schema=Number(db.prepare("SELECT max(version) AS version FROM schema_migrations").get()?.version);
    if (![54,55].includes(schema)) throw new Error("Unrecognized database schema; no plan produced.");
    const drama=db.prepare("SELECT * FROM drama_projects WHERE folder_id=?").get(dramaId);
    const project=str(drama?.shared_asset_canvas_id);
    if (!project || !db.prepare("SELECT 1 FROM canvas_projects WHERE id=?").get(project) || query(db,"SELECT folder_id FROM drama_projects WHERE shared_asset_canvas_id=?",project).length!==1)
        throw new Error("Shared canvas owner missing or ambiguous.");
    const groups:Group[]=[], actions:Op[]=[], guard:any[]=[], issues:string[]=[], byNode=new Map<string,Group>(), byAsset=new Map<string,Group>();
    const nodes=new Map<string,Row>(), grouped=new Map<string,Row[]>(), cache=new Map<string,Media>(), registered=new Map<string, Set<string>>();
    const remember=(tag:string,raw:any)=>guard.push([tag,digest(raw)]);
    remember("owner",drama);
    for (const r of query(db,"SELECT * FROM canvas_nodes WHERE project_id=? ORDER BY node_id",project)) {
        remember("node:"+r.node_id,r);
        try { const node=decodeStoredJson<Row>(r.node_json);if(node.id===r.node_id) nodes.set(r.node_id,node); else issues.push("invalid canvas node: "+r.node_id); }
        catch { issues.push("unrecognized canvas node: "+r.node_id); }
    }
    for (const r of db.prepare("SELECT * FROM assets ORDER BY id").iterate() as Iterable<Row>) {
        let md:Row;
        try { md=obj(decodeStoredJson(r.metadata_json)); } catch { issues.push("unrecognized catalog metadata: "+r.id);continue; }
        const s=obj(md.sharedAssetSource);
        if (s.sourceProjectId!==project && s.dramaId!==dramaId && !(r.drama_id===dramaId && Object.keys(s).length)) continue;
        remember("asset:"+r.id,r);
        const key=str(s.sourceNodeId);
        (grouped.get(key)??grouped.set(key,[]).get(key)!).push({...r,md,s});
    }
    for(const r of db.prepare("SELECT * FROM shared_library_receipts ORDER BY operation_id").iterate() as Iterable<Row>) {
        let receipt:Row;
        try{receipt=obj(decodeStoredJson(r.receipt_json));}catch{issues.push("unrecognized library receipt");continue;}
        const s=obj(receipt.source);
        if (!sameAddress(s,dramaId,project,str(s.sourceNodeId))) continue;
        remember("receipt:"+r.operation_id,r);
        if(receipt.assetId===s.assetId && us(s.assetId))
            (registered.get(s.sourceNodeId)??registered.set(s.sourceNodeId,new Set()).get(s.sourceNodeId)!).add(s.assetId);
    }
    const registry = (table:string) => tables(db,table)?query(db,"SELECT * FROM "+table+" WHERE source_drama_id=? ORDER BY 1,2,3,4,5",dramaId):[];
    const identities=registry("shared_asset_identities"),aliases=registry("shared_asset_aliases"),links=registry("shared_asset_entity_links");
    remember("registry", [identities,aliases,links]);
    const sharedDraft=db.prepare("SELECT * FROM canvas_productions WHERE project_id=?").get(project);
    let director:Row={};
    if(sharedDraft) { remember("source",sharedDraft); try { if (!sharedDraft.archived_at) director=obj(decodeStoredJson<Row>(sharedDraft.draft_json).director); } catch {issues.push("unrecognized shared draft");} }
    const plans=Array.isArray(director.source?.asset_plan)?director.source.asset_plan:[], bindings=obj(director.assets);
    remember("formal-draft-entity-links",plans.filter((p:Row)=>p?.entity_id).map((p:Row)=>[p.entity_id,p.id,p.kind,bindings[p.id]?.nodeId]));
    const sortedNodes=sorted([...grouped.keys(),...Array.from(nodes).filter(([,n])=>entityKinds.has(n.type)&&!n.metadata?.sharedAssetReference).map(([id])=>id)]);
    for(const nodeId of sortedNodes) {
        const list=grouped.get(nodeId)??[], n=nodes.get(nodeId), kind=str(n?.type??list[0]?.kind), m=obj(n?.metadata);
        const group:Group={nodeId,kind,assetIds:sorted(list.map(r=>r.id)),sources:list.map(r=>({directoryId:r.id,declaredAssetId:str(r.s.assetId),projectId:str(r.s.sourceProjectId),nodeId:str(r.s.sourceNodeId),dramaId:str(r.s.dramaId)})),media:n?mediaFor(db,n,mediaRoot,cache):[],references:[],level:"D",reason:"missing node, directory, or authority evidence"};
        groups.push(group); byNode.set(nodeId,group);for(const id of group.assetIds) byAsset.set(id,group);
        if (!n || !list.length) continue;
        if (!entityKinds.has(kind)) {group.reason="unsupported source kind; retain existing source";continue;}
        if (list.some(r=>r.drama_id!==dramaId||r.kind!==kind||!sameAddress(r.s,dramaId,project,nodeId))) {group.level="C";group.reason="scope, kind, or source address disagrees";continue;}
        if(m.sharedAssetReference||m.sharedAssetOrigin||m.characterLookOf||m.lookOf||m.sceneLookOf||m.propLookOf) {group.level="E";group.reason="independent look or consumer reference; retain";continue;}
        if(group.media.length===0 || group.media.some(x=>!x.verified)) {group.reason="no complete verified current media manifest";continue;}
        if(list.some(r=>{try{return Object.keys(obj(decodeStoredJson(r.data_json))).length!==0 || us(r.cover_url);}catch{return true;}})) {
            group.level="C";group.reason="legacy directory has independent content or unknown storage; preserve original choices";continue;
        }
        const registeredIds=identities.filter(i=>i.source_project_id===project&&i.source_node_id===nodeId);
        const nodeRedirect=aliases.find(a=>a.kind===kind && a.alias_type==="node" && a.alias_project_id===project && a.alias_id===nodeId);
        if(nodeRedirect) {
            const target=identities.find(i=>i.kind===kind&&i.canonical_asset_id===nodeRedirect.canonical_asset_id&&i.state==="active"&&i.source_project_id===project);
            const valid=target&&nodes.has(target.source_node_id)&&group.assetIds.every(id=>aliases.some(a=>a.kind===kind&&a.alias_type==="asset"&&a.alias_id===id&&a.canonical_asset_id===target.canonical_asset_id));
            group.level=valid?"E":"C";group.reason=valid?"verified historical redirect; preserve original node and directory":"node redirect lacks consistent directory authority";
            if(valid){group.canonicalId=target!.canonical_asset_id;group.canonicalNodeId=target!.source_node_id;group.revision=target!.identity_revision;}
            continue;
        }
        const explicit=sorted([str(m.sharedLibraryAssetId),...Array.from(registered.get(nodeId)??[]),...registeredIds.map(i=>i.canonical_asset_id)].filter(Boolean));
        if(explicit.length>1 || explicit.length===1 && !group.assetIds.includes(explicit[0]) || registeredIds.some(i=>i.kind!==kind||i.state!=="active")) {group.level="C";group.reason="competing explicit directory authorities";continue;}
        if(!explicit.length) continue;
        const canonical=explicit[0];
        if(list.some(r=>r.s.assetId!==r.id && r.s.assetId!==canonical) || !list.some(r=>r.id===canonical&&r.s.assetId===canonical) ||
            group.assetIds.some(id=>aliases.some(a=>a.kind===kind&&a.alias_type==="asset"&&a.alias_id===id&&a.canonical_asset_id!==canonical)||
                links.some(l=>l.kind===kind && l.canonical_asset_id===id && id!==canonical) ||
                identities.some(i=>i.kind===kind&&i.canonical_asset_id===id&&(i.source_node_id!==nodeId||i.source_project_id!==project)))) {
            group.level="C";group.reason="contradictory directory/alias linkage";continue;
        }
        group.canonicalId=canonical;group.canonicalNodeId=nodeId;group.revision=registeredIds[0]?.identity_revision;
        group.level=list.length>1?"A":"E";
        group.reason=list.length>1?"same registered physical node, actual owner and kind, unique authority":"one independent source; keep";
    }
    // B requires a formal shared plan + actual current producer binding + exact physical source and matching content.
    // A user's visible node fields, ID prefixes, a matching name, or SHA alone are never enough.
    for(const g of groups) {
        const node=nodes.get(g.nodeId), entity=obj(node?.metadata?.productionEntity);
        if(!node || entity.ownerKind!=="canvas" || entity.ownerId!==project || entity.kind!==g.kind || !us(entity.entityId) || (g.canonicalNodeId && g.canonicalNodeId!==g.nodeId)) continue;
        const matching=plans.filter((p:Row)=> p?.kind===g.kind && p.entity_id===entity.entityId && bindings[p.id]?.nodeId===g.nodeId && p.sharedSource);
        if(!matching.length)continue;
        const targets=sorted(matching.map((p:Row)=>str(p.sharedSource.sourceNodeId)));
        if(targets.length===1&&targets[0]===g.nodeId) continue;
        const target=targets.length===1?byNode.get(targets[0]):undefined;
        // The old synchronizer wrote sharedLibraryAssetId on the projection
        // itself, so a mere self-directory record does not establish independent
        // authority. A registered identity, explicit library write receipt,
        // entity link or conflicting payload still is competing evidence.
        const selfDirectoryOnly=!!g.canonicalId && g.canonicalId!==target?.canonicalId
            && !identities.some(i=>i.source_project_id===project&&i.source_node_id===g.nodeId)
            && !registered.get(g.nodeId)?.size
            && !links.some(l=>l.kind===g.kind&&g.assetIds.includes(l.canonical_asset_id))
            && !aliases.some(a=>a.kind===g.kind&&((a.alias_type==="node"&&a.alias_project_id===project&&a.alias_id===g.nodeId)||
                (a.alias_type==="asset"&&g.assetIds.includes(a.alias_id))));
        if(!target || !target.canonicalId || target.canonicalNodeId!==target.nodeId || !["A","E"].includes(target.level) || matching.some((p:Row)=>!sameAddress(p.sharedSource,dramaId,project,target.nodeId) || p.sharedSource.assetId!==target.canonicalId) ||
            (g.canonicalId&&g.canonicalId!==target.canonicalId&&!selfDirectoryOnly) || target.kind!==g.kind || !g.sources.length || g.sources.some(s=>!sameAddress({dramaId:s.dramaId,sourceProjectId:s.projectId,sourceNodeId:s.nodeId},dramaId,project,g.nodeId)) ||
            g.level==="C"||g.reason.includes("independent look")) { g.level="C"; g.reason="draft binding conflicts with source authority"; continue; }
        if(!g.media.length||g.media.some(m=>!m.verified)) {g.level="D";g.reason="incomplete projection media evidence";continue;}
        if(digest(content(node))!==digest(content(nodes.get(target.nodeId)!))) {g.level="C";g.reason="different current source contents; preserve both";continue;}
        g.level="B";g.canonicalId=target.canonicalId;g.canonicalNodeId=target.nodeId;g.reason="verified current director entity binding and equivalent content";
        g.pending="requires alias-aware live consumers and read-only retirement of old physical node; no changes planned";
    }
    issues.push(...inspectReferences(db,project,byNode,byAsset));
    // B is opt-in even on a prepared copy. A running/uncertain request may still
    // write to the historical physical node. Never rewrite its receipt or retire
    // the address while any scoped task can still be executing.
    const activeTasks=includeProjections?query(db,`SELECT id,status,project_id FROM tasks WHERE status IN ('queued','running','awaiting_confirmation')
        AND (project_id IS NULL OR project_id=? OR project_id IN (SELECT canvas_id FROM drama_episodes WHERE drama_id=?)) ORDER BY id`,project,dramaId):[];
    const activeJobs=includeProjections&&tables(db,"drama_pipeline_jobs")?query(db,"SELECT id,status FROM drama_pipeline_jobs WHERE drama_id=? AND status IN ('queued','running','awaiting_review') ORDER BY id",dramaId):[];
    remember("projection-admission",[includeProjections,activeTasks,activeJobs]);
    const canonicalPlanned=new Set<string>();
    function ensureCanonical(g:Group) {
        const canonicalId=g.canonicalId!,kind=g.kind,nodeId=g.canonicalNodeId!;
        const key=kind+"\0"+canonicalId;
        if(!identities.some(i=>i.kind===kind&&i.canonical_asset_id===canonicalId)&&!canonicalPlanned.has(key)) {
            canonicalPlanned.add(key); actions.push({type:"canonical",assetId:canonicalId,canonicalId,kind,nodeId});
        }
    }
    for(const g of groups) {
        if(g.level==="B") g.suggestions=g.references.filter(r=>r.status==="live"&&!r.needsContext).map(ref=>({ref,to:ref.matches==="asset"?g.canonicalId!:g.canonicalNodeId!}));
        if(g.level!=="A"||!g.canonicalId||issues.length)continue;
        const canonicalId=g.canonicalId,kind=g.kind,nodeId=g.nodeId;
        ensureCanonical(g);
        for(const assetId of g.assetIds) if(assetId!==canonicalId && !aliases.some(a=>a.kind===kind&&a.alias_type==="asset"&&a.alias_id===assetId&&a.canonical_asset_id===canonicalId))
            actions.push({type:"asset-alias",assetId,canonicalId,kind,nodeId});
    }
    for(const g of groups.filter(g=>g.level==="B")) {
        if(!includeProjections) continue;
        if(activeTasks.length||activeJobs.length) {g.pending="scope contains active or unowned tasks; projection mapping deferred";continue;}
        if(issues.length||g.references.some(r=>r.status==="live"&&r.needsContext&&r.table!=="canvas_nodes"&&r.table!=="canvas_productions")) {
            g.pending="unknown active reference context; projection mapping deferred";continue;
        }
        const target=byNode.get(g.canonicalNodeId!)!;
        if(g.sources.some(a=>a.declaredAssetId!==a.directoryId&&a.declaredAssetId!==g.canonicalId)
            || g.assetIds.some(id=>id===g.canonicalId || identities.some(i=>i.canonical_asset_id===id)
                || links.some(l=>l.canonical_asset_id===id)
                || aliases.some(a=>a.alias_type==="asset"&&a.alias_id===id))
            || aliases.some(a=>a.alias_type==="node"&&a.alias_project_id===project&&a.alias_id===g.nodeId)) {
            g.pending="competing registry or directory evidence; projection mapping deferred";continue;
        }
        ensureCanonical(target);
        for(const assetId of g.assetIds) actions.push({type:"asset-alias",assetId,canonicalId:g.canonicalId!,kind:g.kind,nodeId:g.nodeId});
        actions.push({type:"node-alias",assetId:g.nodeId,canonicalId:g.canonicalId!,kind:g.kind,nodeId:g.nodeId});
        g.pending="verified redirect planned on isolated copy only; original media and physical node retained";
    }
    const revisions={sharedDraft:sharedDraft?Number(sharedDraft.revision):null, canvasCommit:db.prepare("SELECT max(revision) AS revision FROM canvas_operation_batches WHERE project_id=?").get(project)?.revision??null};
    const counts={sourceNodes:nodes.size, directoryRows:[...grouped.values()].reduce((sum,g)=>sum+g.length,0), currentIdentities:identities.length,
        currentAliases:aliases.length, entityLinks:links.length, plannedIdentities:actions.filter(a=>a.type==="canonical").length, plannedAliases:actions.filter(a=>a.type==="asset-alias").length, plannedNodeAliases:actions.filter(a=>a.type==="node-alias").length,
        referencesObservedLive:groups.reduce((s,g)=>s+g.references.filter(r=>r.status==="live").length,0),referencesObservedFrozen:groups.reduce((s,g)=>s+g.references.filter(r=>r.status==="frozen").length,0)};
    return {algorithm:"shared-source-rehearsal/2",includeProjections,schema,revisions,counts,scope:"drama:"+dramaId,project,baseline:digest(guard),issues:sorted(issues),groups,actions,
        frozenPolicy:"No source, draft, published snapshot, task/engine receipt, physical node, or media file is rewritten."};
}
