import { canonicalProduction } from "./production-canonical.js";

type Conflict = {path:string;baseline:unknown;local:unknown;remote:unknown};
const equal=(a:unknown,b:unknown)=>canonicalProduction(a)===canonicalProduction(b);
const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const keyed=(v:unknown):v is Array<Record<string,unknown>>=>Array.isArray(v)&&v.every(row=>plain(row)&&typeof row.id==="string")&&new Set(v.map(row=>row.id)).size===v.length;
const own=(v:Record<string,unknown>,k:string)=>Object.hasOwn(v,k)?v[k]:undefined;

/** Three-way merge with absence distinct from JSON null. Independent fields and
 * existing ID-addressed shot/Clip rows merge. Structural competing array edits
 * and same-field conflicting edits are returned, not replaced by the last writer. */
export function mergeFolderSource(file:string,baseline:string,local:string,remote:string):{text?:string;conflicts:Conflict[]} {
    if(local===remote)return {text:remote,conflicts:[]};
    if(local===baseline)return {text:remote,conflicts:[]};
    if(remote===baseline)return {text:local,conflicts:[]};
    if(!file.endsWith(".json"))return {conflicts:[{path:"$",baseline,local,remote}]};
    let values:unknown[];
    try{values=[baseline,local,remote].map(text=>JSON.parse(text));}catch{return {conflicts:[{path:"$",baseline,local,remote}]};}
    const conflicts:Conflict[]=[];
    const merge=(b:unknown,l:unknown,r:unknown,at:string):unknown=>{
        if(equal(l,r))return l;
        if(equal(l,b))return r;
        if(equal(r,b))return l;
        if(b===undefined&&plain(l)&&plain(r)&&(at==="$/canvasLayout"||at==="$/canvasLayout/positions")){
            // Two view-only edits introducing the layout concurrently: preserve independent node coordinates.
            return merge({},l,r,at);
        }
        if(plain(b)&&plain(l)&&plain(r)){
            const out:Record<string,unknown>=Object.create(null);
            for(const k of new Set([...Object.keys(b),...Object.keys(l),...Object.keys(r)])){
                const value=merge(own(b,k),own(l,k),own(r,k),at+"/"+k.replaceAll("~","~0").replaceAll("/","~1"));
                if(value!==undefined)out[k]=value;
            }
            return out;
        }
        if(keyed(b)&&keyed(l)&&keyed(r)){
            const ids=(v:Record<string,unknown>[])=>v.map(row=>String(row.id));
            const bi=ids(b),li=ids(l),ri=ids(r);
            // Handle independent edits and deletions with only one ordering
            // author. Concurrent incompatible structural edits stay conflicts.
            const order=equal(li,ri)?li:equal(li,bi)?ri:equal(ri,bi)?li:null;
            if(order){
                const bm=new Map(b.map(row=>[String(row.id),row])),lm=new Map(l.map(row=>[String(row.id),row])),rm=new Map(r.map(row=>[String(row.id),row]));
                const merged=new Map<string,unknown>();
                for(const id of new Set([...bi,...li,...ri]))merged.set(id,merge(bm.get(id),lm.get(id),rm.get(id),at+"/@"+id));
                return order.flatMap(id=>merged.get(id)===undefined?[]:[merged.get(id)]);
            }
        }
        conflicts.push({path:at,baseline:b,local:l,remote:r});
        return r;
    };
    const result=merge(values[0],values[1],values[2],"$");
    if(conflicts.length)return {conflicts};
    if(equal(result,values[2]))return {text:remote,conflicts:[]};
    if(equal(result,values[1]))return {text:local,conflicts:[]};
    return {text:JSON.stringify(result,null,2)+"\n",conflicts:[]};
}
