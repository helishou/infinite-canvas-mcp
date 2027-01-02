import {characterPortraitAuthority, type CharacterPortraitAuthority} from "./character-portrait-authority.js";
import {decodeStoredJson} from "../json-storage.js";
import { createHash } from "node:crypto";
import type { Asset, BackendDatabase } from "../db.js";
import { readOrderedNodes, readProjectHeader, withProjectRead } from "../stores/canvas-project-storage.js";

export type SharedKind = "character" | "scene" | "prop";
export type IdentityOwner = {kind: "canvas" | "episode"; id: string};
export type ExactSource = {dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string};
type IdentityInput = Partial<ExactSource> & {consumerOwner: IdentityOwner; kind: SharedKind; entityRef?: {kind: string; id: string; ownerKind?:string;ownerId?:string}};
type Candidate = ExactSource & {kind: SharedKind; name:string; aliases:string[]; description?:string; identityRevision:number; sourceRevision:number; sourceRole:"canonical"|"unresolved"; storageKey?:string;portraitAuthority?:CharacterPortraitAuthority};
type Res = {status:"resolved";canonical:ExactSource;identityRevision:number;sourceRevision:number;matchedBy:"canonical"|"explicit-source"|"verified-alias"}
 | {status:"missing"|"conflict"|"ambiguous";code:"SHARED_SOURCE_MISSING"|"SHARED_SOURCE_CONFLICT"|"SHARED_SOURCE_AMBIGUOUS";reason:string;candidates:Candidate[]}
 | {status:"forbidden";code:"SHARED_SOURCE_OWNER_MISMATCH"};
type Row = {canonical_asset_id:string;source_project_id:string;source_node_id:string;identity_revision:number;source_revision:number;state:string};
type Scope = {dramaId:string;projectId:string};
const obj=(v:unknown):Record<string,any> => v && typeof v==="object" && !Array.isArray(v)?v as Record<string,any>:{};
const str=(v:unknown) => typeof v==="string"?v:"";
export const isSharedKind=(v:string):v is SharedKind=>["character","scene","prop"].includes(v);
function scope(db:BackendDatabase,owner:IdentityOwner):Scope|undefined {
 const row=(owner.kind==="episode" ? db.db.prepare("SELECT p.folder_id AS dramaId,p.shared_asset_canvas_id AS projectId FROM drama_episodes e JOIN drama_projects p ON p.folder_id=e.drama_id WHERE e.id=?")
 :db.db.prepare("SELECT p.folder_id AS dramaId,p.shared_asset_canvas_id AS projectId FROM drama_projects p WHERE p.shared_asset_canvas_id=? OR EXISTS(SELECT 1 FROM drama_episodes e WHERE e.drama_id=p.folder_id AND e.canvas_id=?)"))
 .get(...(owner.kind==="episode"?[owner.id]:[owner.id,owner.id])) as Scope|undefined;
 return row?.projectId ? row : undefined;
}
export function identityAt(db:BackendDatabase, project:string,node:string){
 return db.db.prepare("SELECT * FROM shared_asset_identities WHERE source_project_id=? AND source_node_id=?").get(project,node) as (Row & {kind:string;source_drama_id:string})|undefined;
}
/** A verified historical physical address is never another editable source.
 * Use the registry itself rather than a mutable node flag; even if the old
 * node disappears the redirect remains authoritative and reserves its ID. */
export function sharedNodeAlias(db:BackendDatabase, project:string, node:string) {
 return db.db.prepare(`SELECT a.kind,a.source_drama_id,a.canonical_asset_id,i.source_node_id,i.state
  FROM shared_asset_aliases a JOIN shared_asset_identities i
  ON i.source_drama_id=a.source_drama_id AND i.kind=a.kind AND i.canonical_asset_id=a.canonical_asset_id
  WHERE a.alias_type='node' AND a.alias_project_id=? AND a.alias_id=?
  ORDER BY a.kind`).all(project,node) as Array<{kind:SharedKind;source_drama_id:string;canonical_asset_id:string;source_node_id:string;state:string}>;
}
function conflict(message:string):never {throw Object.assign(new Error(message),{code:"SHARED_SOURCE_CONFLICT",status:409});}
/** Writer only. No existing mapping can be claimed by a different asset or revived after retirement. */
export function registerSharedIdentity(db:BackendDatabase,kind:SharedKind,source:ExactSource,evidence:string){
 if(!db.db.isTransaction)throw new Error("共享来源登记必须随所属写事务提交");
 const s=scope(db,{kind:"canvas",id:source.sourceProjectId});
 if(!s || s.dramaId!==source.dramaId || s.projectId!==source.sourceProjectId)conflict("共享来源不属于该剧目");
 if(sharedNodeAlias(db,source.sourceProjectId,source.sourceNodeId).length) conflict("历史共享节点已建立来源映射，请在权威源节点编辑");
 const existing=identityAt(db,source.sourceProjectId,source.sourceNodeId);
 if(existing){if(existing.state!=="active"||existing.kind!==kind||existing.source_drama_id!==s.dramaId||existing.canonical_asset_id!==source.assetId)conflict("共享来源节点已有不同归属");return;}
 // Library saves and media review are also identity writers; an old projection
 // must not become an independent authority through either of these entrances.
 const raw=readOrderedNodes(db.db,source.sourceProjectId,[source.sourceNodeId])[0] as Record<string,any>|undefined;
 if(raw && (raw.metadata?.directorNodeRole==="projection" || (raw.metadata?.productionEntity &&
    hasOtherFormalSharedSource(sourceDirector(db,s.projectId),raw,s.dramaId,s.projectId,kind))))
  conflict("旧制作投影不拥有独立共享来源，请先核对其正式资产身份");
 const held=db.db.prepare("SELECT 1 FROM shared_asset_identities WHERE source_drama_id=? AND kind=? AND canonical_asset_id=?").get(s.dramaId,kind,source.assetId);
 if(held)conflict("共享资产已有另一来源或已退役");
 db.db.prepare("INSERT INTO shared_asset_identities(source_drama_id,kind,canonical_asset_id,source_project_id,source_node_id,evidence) VALUES(?,?,?,?,?,?)").run(s.dramaId,kind,source.assetId,s.projectId,source.sourceNodeId,evidence);
}
export function registerPrimaryEntity(db:BackendDatabase, kind:SharedKind,src:ExactSource,entityId:string) {
 const args=[src.dramaId,kind,"canvas",src.sourceProjectId,entityId,"primary",""];
 const existing=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_entity_links WHERE source_drama_id=? AND kind=? AND owner_kind=? AND owner_id=? AND entity_id=? AND role=? AND slot=?").get(...args);
 if(existing){if(existing.canonical_asset_id!==src.assetId)conflict("该制作实体已有其他共享主源");return;}
 db.db.prepare("INSERT INTO shared_asset_entity_links(source_drama_id,kind,owner_kind,owner_id,entity_id,role,slot,canonical_asset_id,evidence) VALUES(?,?,?,?,?,?,?,?,?)").run(...args,src.assetId,"formal-entity");
}
/** Compare semantic source content only; workspace geometry and execution indicators are not candidate identity. */
export function sourceContentRevision(node:Record<string,any>) {
 const m=obj(node.metadata), prefix=str(node.type), keys=["sharedLibraryAssetId","productionEntity","productionAssetId","storageKey","characterLookOf","lookOf",prefix+"Name",prefix+"Description",prefix+"Aliases",prefix+"Images",prefix+"Image",prefix+"PrimaryIndex"];
 const bytes=createHash("sha256").update(JSON.stringify([node.type,node.title,...keys.map(k=>m[k])])).digest();
 return bytes.readUIntBE(0,6);
}
function sourceDirector(db:BackendDatabase,id:string) {
 const row=db.db.prepare("SELECT draft_json FROM canvas_productions WHERE project_id=?").get(id);
 return row ? obj(obj(decodeStoredJson<Record<string,any>>(row.draft_json)).director) : {};
}
/** A legacy projection can carry its own sharedLibraryAssetId. That self-pointer
 * is not authority when the actual formal binding explicitly identifies another source.
 * No name, prefix or media similarity participates in this test. */
export function hasOtherFormalSharedSource(director: Record<string,any>, node: Record<string,any>, dramaId: string, projectId: string, kind:SharedKind) {
 const entity=obj(node.metadata?.productionEntity), plans=director.source?.asset_plan;
 if(entity.ownerKind!=="canvas"||entity.ownerId!==projectId||entity.kind!==kind||!str(entity.entityId)||!Array.isArray(plans))return false;
 return plans.some((p:any)=>{
  const id=str(p?.asset_id||p?.id), ref=obj(p?.sharedSource);
  return p?.kind===kind && str(p.entity_id||p.id||p.asset_id)===entity.entityId && id &&
   director.assets?.[id]?.nodeId===node.id && ref.dramaId===dramaId && ref.sourceProjectId===projectId &&
   !!str(ref.assetId) && !!str(ref.sourceNodeId) && ref.sourceNodeId!==node.id;
 });
}
/**
 * A pre-registry generated entity placeholder can coexist with a real library
 * source. Recognize it only during an explicit production write, with the
 * same formal owner/entity/asset plan and zero independent content. The
 * physical node and its old records remain intact for historical receipts.
 * Anything carrying media, user metadata, a competing asset or a task is
 * left unresolved for an explicit source decision.
 */
export function reconcileEmptySharedProjections(db:BackendDatabase,projectId:string,director:Record<string,any>) {
 if(!db.db.isTransaction)throw new Error("共享来源核对必须随所属写事务提交");
 const s=scope(db,{kind:"canvas",id:projectId});
 if(!s||s.projectId!==projectId)return false;
 const plans=director.source?.asset_plan;
 if(!Array.isArray(plans))return false;
 const raw=readOrderedNodes(db.db,projectId) as Record<string,any>[];
 const byNode=new Map(raw.map(n=>[n.id,n]));
 const directory=db.listSharedAssetRecordsForProject(projectId);
 const edges=db.db.prepare("SELECT connection_json FROM canvas_connections WHERE project_id=?").all(projectId).map(r=>obj(decodeStoredJson(r.connection_json)));
 let changed=false;
 const empty=(v:any):boolean=>v===undefined||v===null||v===""||v===false||v===0||Array.isArray(v)&&!v.length||typeof v==="object"&&!Array.isArray(v)&&Object.values(v).every(empty);
 for(const n of raw){
  const kind=str(n.type),m=obj(n.metadata),binding=obj(m.productionEntity),assetId=str(m.productionAssetId);
  if(!isSharedKind(kind)||!assetId||binding.ownerKind!=="canvas"||binding.ownerId!==projectId||binding.kind!==kind||!str(binding.entityId)
      ||m.productionLayoutUnitId!==`entity:${kind}:${binding.entityId}`||m.directorNodeRole==="formal-source"||m.sharedAssetReference||m.sharedAssetOrigin
      ||identityAt(db,projectId,n.id)||sharedNodeAlias(db,projectId,n.id).length)continue;
  const generated="production-entity-"+createHash("sha256").update(["canvas",projectId,kind,binding.entityId].join("\0")).digest("hex").slice(0,24);
  if(n.id!==generated)continue;
  const sameEntity=plans.filter((p:any)=>p.kind===kind&&str(p.entity_id||p.id||p.asset_id)===binding.entityId);
  if(sameEntity.length!==1||str(sameEntity[0].asset_id||sameEntity[0].id)!==assetId)continue;
  const plan=sameEntity[0], proof=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:projectId},kind,assetId});
  if(proof.status!=="resolved"||proof.canonical.assetId!==assetId||proof.canonical.sourceNodeId===n.id)continue;
  const src=proof.canonical,target=byNode.get(src.sourceNodeId),tm=obj(target?.metadata),ref=obj(plan.sharedSource);
  if(!target||target.type!==kind||tm.sharedLibraryAssetId!==assetId||tm.directorNodeRole==="projection"||tm.sharedAssetReference||tm.sharedAssetOrigin)continue;
  const authority=directory.find(a=>a.id===assetId&&a.kind===kind&&a.dramaId===s.dramaId);
  const address=authority&&directorySource(authority);
  if(!address||address.assetId!==assetId||address.dramaId!==s.dramaId||address.sourceProjectId!==projectId||address.sourceNodeId!==target.id)continue;
  if(plan.sharedSource&&(ref.dramaId!==s.dramaId||ref.assetId!==assetId||ref.sourceProjectId!==projectId||ref.sourceNodeId!==target.id))continue;
  const targetBinding=obj(tm.productionEntity);
  if(tm.productionEntity&&(targetBinding.ownerKind!=="canvas"||targetBinding.ownerId!==projectId||targetBinding.kind!==kind||targetBinding.entityId!==binding.entityId))continue;
  const formal=director.assets?.[assetId];
  if(formal?.nodeId && ![n.id,target.id].includes(formal.nodeId))continue;
  const entityLink=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_entity_links WHERE source_drama_id=? AND kind=? AND owner_kind='canvas' AND owner_id=? AND entity_id=? AND role='primary' AND slot=''").get(s.dramaId,kind,projectId,binding.entityId);
  if(entityLink&&entityLink.canonical_asset_id!==assetId)continue;
  if(db.db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND node_id=? LIMIT 1").get(projectId,n.id)
      ||db.db.prepare("SELECT 1 FROM generation_logs WHERE project_id=? AND node_id=? LIMIT 1").get(projectId,n.id)
      ||db.db.prepare("SELECT 1 FROM drama_asset_versions WHERE source_project_id=? AND source_node_id=? LIMIT 1").get(projectId,n.id)
      ||db.db.prepare("SELECT 1 FROM production_clip_source_dependencies WHERE source_project_id=? AND source_node_id=? LIMIT 1").get(projectId,n.id)
      ||edges.some(e=>e.fromNodeId===n.id||e.toNodeId===n.id))continue;
  // A generated caption can be absent, or identical to the authority.
  // An independently edited caption, voice, look, prompt, result, or novel
  // metadata field is not treated as an empty projection.
  const layoutOnly=new Set(["productionEntity","productionAssetId","productionLayoutUnitId","productionLayoutBounds","directorNodeRole"]);
  const semantic=new Set([kind+"Name",kind+"CanonicalName",kind+"Description",kind+"Aliases"]);
  const legacyId="shared-"+createHash("sha256").update(s.dramaId+"\0"+n.id).digest("hex").slice(0,24);
  if(n.title&&n.title!==target.title||Object.entries(m).some(([key,v])=>{
   if(layoutOnly.has(key))return false;
   if(key==="sharedLibraryAssetId")return !empty(v)&&v!==legacyId;
   if(semantic.has(key))return !empty(v)&&JSON.stringify(v)!==JSON.stringify(tm[key]);
   return !empty(v);
  }))continue;
  if(Object.entries(n).some(([key,v])=>!["id","type","title","metadata","position","width","height","selected","zIndex"].includes(key)&&!empty(v)))continue;
  const records=directory.filter(a=>directorySource(a).sourceNodeId===n.id);
  if(records.some(a=>a.id!==legacyId||a.kind!==kind||a.dramaId!==s.dramaId||a.source!=="production-shared"||!empty(a.coverUrl)||!empty(a.note)||!empty(a.tags)||!empty(a.folderId)||!empty(a.data)
      ||Object.keys(obj(a.metadata)).some(k=>!["projectId","nodeId","sharedAssetSource"].includes(k))
      ||directorySource(a).dramaId!==s.dramaId||directorySource(a).sourceProjectId!==projectId||![legacyId,assetId].includes(directorySource(a).assetId)))continue;
  if(records.length>1||db.db.prepare("SELECT 1 FROM shared_asset_identities WHERE source_drama_id=? AND kind=? AND canonical_asset_id=? UNION ALL SELECT 1 FROM shared_asset_entity_links WHERE source_drama_id=? AND kind=? AND canonical_asset_id=? UNION ALL SELECT 1 FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type='asset' AND alias_id=?").get(s.dramaId,kind,legacyId,s.dramaId,kind,legacyId,s.dramaId,kind,legacyId))continue;
  // Do not redirect archived/selected media or a producer binding with a
  // material result. The canonical source is separately proven by its tuple.
  if(formal?.nodeId===n.id&&(formal.status!=="planned"||Object.entries(formal).some(([key,value])=>!["nodeId","version","status","assetId"].includes(key)&&!empty(value))))continue;
  // A selected-result binding or a second active asset may preserve the node
  // as an independent source despite its currently empty thumbnail.
  if(Object.entries(obj(director.assets)).some(([id,value])=>id!==assetId&&obj(value).nodeId===n.id)
      ||JSON.stringify(director.source?.subject_registry||[]).includes(JSON.stringify(n.id))
      ||JSON.stringify(director.artifacts||[]).includes(JSON.stringify(n.id)))continue;
  registerSharedIdentity(db,kind,src,"verified-library-source");
  registerPrimaryEntity(db,kind,src,binding.entityId);
  const insert=db.db.prepare("INSERT INTO shared_asset_aliases(source_drama_id,kind,alias_type,alias_project_id,alias_id,canonical_asset_id,evidence) VALUES(?,?,?,?,?,?,?)");
  insert.run(s.dramaId,kind,"node",projectId,n.id,assetId,"empty-generated-formal-projection");
  if(records.length)insert.run(s.dramaId,kind,"asset","",legacyId,assetId,"empty-generated-formal-projection");
  if(formal?.nodeId===n.id)formal.nodeId=target.id;
  changed=true;
 }
 return changed;
}
function directorySource(a:Asset){return obj(a.metadata?.sharedAssetSource);}
function actualCandidates(db:BackendDatabase,s:Scope,kind:SharedKind) {
 const project=readProjectHeader(db.db,s.projectId);
 if(!project)return [];
 const byNode=new Map<string,Asset[]>();
 for(const a of db.listSharedAssetRecordsForProject(s.projectId)){
  const p=directorySource(a); if(a.dramaId!==s.dramaId||p.dramaId!==s.dramaId||p.sourceProjectId!==s.projectId||!p.sourceNodeId)continue;
  byNode.set(p.sourceNodeId,[...(byNode.get(p.sourceNodeId)||[]),a]);
 }
 const registry=new Map((db.db.prepare("SELECT * FROM shared_asset_identities WHERE source_drama_id=? AND kind=? AND source_project_id=?").all(s.dramaId,kind,s.projectId) as Row[]).map(r=>[r.source_node_id,r]));
 const redirectedNodes=new Set((db.db.prepare("SELECT alias_id FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type='node' AND alias_project_id=?").all(s.dramaId,kind,s.projectId)).map(r=>r.alias_id));
 const out:Candidate[]=[];
 const canvasNodes=readOrderedNodes(db.db,s.projectId);
 let configPlan: Record<string,any>|undefined;
 for(const n of canvasNodes as Record<string,any>[]){
  const m=obj(n.metadata),row=registry.get(n.id),all=byNode.get(n.id)||[];
  if(m.sharedAssetReference||m.sharedAssetOrigin||row?.state==="retired"||redirectedNodes.has(n.id))continue;
  const config=n.type==="config"&&str(m.productionAssetId)&&str(m.storageKey).startsWith("image:");
  if((config || m.productionEntity) && !configPlan) {
   configPlan=sourceDirector(db,s.projectId);
  }
  const authoredConfig=config && configPlan?.assets?.[m.productionAssetId]?.nodeId===n.id &&
      Array.isArray(configPlan?.source?.asset_plan) && configPlan!.source.asset_plan.some((p:any)=>
        String(p.asset_id||p.id)===m.productionAssetId && p.kind===kind);
  const proof=all.filter(a=>a.kind===kind||(config&&a.kind==="image"&&a.metadata?.assetId===m.productionAssetId && (authoredConfig || str(m.productionAssetKind)===kind)));
  if(n.type!==kind && !(config && (row||proof.length||authoredConfig)))continue;
  const verifiedVersion=m.productionAssetId && all.some(a=>a.metadata?.versionId && a.metadata?.assetId===m.productionAssetId);
  const preferred=proof.find(a=>a.id===m.sharedLibraryAssetId);
  const chosen=row?.canonical_asset_id||preferred?.id||(proof.length===1?proof[0].id:authoredConfig?str(m.productionAssetId):"");
  const ambiguous=!chosen||(!row && (m.directorNodeRole==="projection" || (configPlan && hasOtherFormalSharedSource(configPlan,n,s.dramaId,s.projectId,kind))))||(!row && m.productionEntity && !preferred && !verifiedVersion && !proof.some(a=>a.id===m.productionAssetId || a.metadata?.assetId===m.productionAssetId));
  for(const assetId of (chosen?[chosen]:proof.length?proof.map(a=>a.id):[""])){
   out.push({dramaId:s.dramaId,assetId,sourceProjectId:s.projectId,sourceNodeId:n.id,kind,name:str(m[kind+"Name"])||str(n.title),aliases:Array.isArray(m[kind+"Aliases"])?m[kind+"Aliases"].filter((x:any)=>typeof x==="string"):[],description:str(m[kind+"Description"])||str(proof.find(a=>a.id===assetId)?.data?.description),identityRevision:row?.identity_revision||0,sourceRevision:row?.source_revision||sourceContentRevision(n),sourceRole:ambiguous?"unresolved":"canonical",
    ...(str(m.storageKey)?{storageKey:str(m.storageKey)}:{})});
  }
 }
 return out;
}
export function searchSharedIdentityCandidates(db:BackendDatabase,input:{consumerOwner:IdentityOwner;kind:SharedKind;name?:string;aliases?:string[]}):Candidate[] {
 return withProjectRead(db.db,()=>{
 const s=scope(db,input.consumerOwner);if(!s)return [];
 const norm=(v:string)=>v.normalize("NFKC").trim().toLocaleLowerCase();
 const names=[input.name||"",...(input.aliases||[])].map(norm).filter(Boolean);
 const matches = actualCandidates(db,s,input.kind).filter(c=>!names.length || [c.name,...c.aliases].some(n=>names.includes(norm(n))));
 if(input.kind!=="character")return matches;
 // Only catalog reads require image authority evidence; keep the hot exact-identity resolution path unchanged.
 const canonical=matches.filter(c=>c.sourceRole==="canonical");
 const nodes=canonical.length?readOrderedNodes(db.db,s.projectId,canonical.map(c=>c.sourceNodeId)) as Record<string,any>[]:[];
 const byId=new Map(nodes.map(n=>[n.id,n]));
 return matches.map(c=>{const node=byId.get(c.sourceNodeId);return c.sourceRole==="canonical"&&node?{...c,portraitAuthority:characterPortraitAuthority(db,node,c)}:c;});
 });
}
/** Read-only: all supplied identifiers must be verifiable and agree. A name is never an identity. */
export function resolveExactSharedIdentity(db:BackendDatabase,input:IdentityInput):Res{
 return withProjectRead(db.db,()=>resolveWithinRead(db,input));
}
function resolveWithinRead(db:BackendDatabase,input:IdentityInput):Res {
 const s=scope(db,input.consumerOwner),fail=(status:"missing"|"conflict"|"ambiguous",reason:string,candidates:Candidate[]=[]):Res=>({status,reason,candidates,code:status==="missing"?"SHARED_SOURCE_MISSING":status==="conflict"?"SHARED_SOURCE_CONFLICT":"SHARED_SOURCE_AMBIGUOUS"});
 const forbidden:Res={status:"forbidden",code:"SHARED_SOURCE_OWNER_MISMATCH"};
 if(!s || input.dramaId && input.dramaId!==s.dramaId || input.sourceProjectId && input.sourceProjectId!==s.projectId) return forbidden;
 const cs=actualCandidates(db,s,input.kind), groups:Candidate[][]=[];
 let alias=false;
 function viaAlias(t:"asset"|"node",id:string) {
  const a=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_aliases WHERE source_drama_id=? AND kind=? AND alias_type=? AND alias_project_id=? AND alias_id=?").get(s!.dramaId,input.kind,t,t==="node"?s!.projectId:"",id);
  if(a)alias=true;
  return a ? cs.filter(c=>c.assetId===a.canonical_asset_id && c.identityRevision>0):undefined;
 }
 if(input.assetId){
  let found=viaAlias("asset",input.assetId)||cs.filter(c=>c.assetId===input.assetId);
  if(!found.length){
   // Compatibility proof: an existing directory ID on the same physical, authoritative node.
   // Never compare ID suffixes, picture names or bytes, and never insert an alias during reads.
   const record=db.getAssetRecord(input.assetId),p=record && directorySource(record);
   if(record?.dramaId===s.dramaId && p?.dramaId===s.dramaId && p.sourceProjectId===s.projectId &&
      (record.kind===input.kind || record.kind==="image") && !db.db.prepare("SELECT 1 FROM shared_asset_identities WHERE source_drama_id=? AND kind=? AND canonical_asset_id=?").get(s.dramaId,input.kind,input.assetId)){
    found=cs.filter(c=>c.sourceRole==="canonical" && c.sourceNodeId===p.sourceNodeId);
    alias=found.length>0;
   }
  }
  if(!found.length) {
   const formal=sourceDirector(db,s.projectId), entry=obj(formal.assets)[input.assetId], plans=formal.source?.asset_plan;
   if(entry?.nodeId && Array.isArray(plans) && plans.filter(p=>p.kind===input.kind && String(p.asset_id||p.id)===input.assetId).length===1) {
    found=cs.filter(c=>c.sourceRole==="canonical" && c.sourceNodeId===entry.nodeId);
    alias=found.length>0;
   }
  }
  groups.push(found);
 }
 if(input.sourceNodeId||input.sourceProjectId){
  if(!input.sourceProjectId||!input.sourceNodeId)return fail("conflict","来源画布与节点必须同时提供");
  groups.push(viaAlias("node",input.sourceNodeId)||cs.filter(c=>c.sourceNodeId===input.sourceNodeId));
 }
 if(input.entityRef){
  const ref=input.entityRef;
  if((ref.kind==="asset"?"prop":ref.kind)!==input.kind || ref.ownerKind && ref.ownerKind!=="canvas" || ref.ownerId&&ref.ownerId!==s.projectId) return fail("conflict","实体引用的类型或所有者不一致");
  const link=db.db.prepare("SELECT canonical_asset_id FROM shared_asset_entity_links WHERE source_drama_id=? AND kind=? AND owner_kind='canvas' AND owner_id=? AND entity_id=? AND role='primary' AND slot=''").get(s.dramaId,input.kind,s.projectId,ref.id);
  groups.push(cs.filter(c=>c.assetId===link?.canonical_asset_id));
 }
 if(!groups.length||groups.every(g=>!g.length))return fail("missing","没有已登记的共享来源");
 if(groups.some(g=>!g.length))return fail("conflict","提供的来源标识不能全部验证");
 const intersection=groups[0].filter(c=>groups.every(g=>g.includes(c)));
 if(!intersection.length)return fail("conflict","提供的来源标识指向不同资产");
 if(intersection.length!==1||intersection[0].sourceRole!=="canonical")return fail("ambiguous","缺少唯一权威来源",intersection);
 const {dramaId,assetId,sourceProjectId,sourceNodeId,identityRevision,sourceRevision}=intersection[0];
 return {status:"resolved",canonical:{dramaId,assetId,sourceProjectId,sourceNodeId},identityRevision,sourceRevision,matchedBy:alias?"verified-alias":input.sourceNodeId?"explicit-source":"canonical"};
}
