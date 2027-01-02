import {registerBatchChannel} from "./batch-channel-turns.js";
import type { CanvasEngineClient } from "./engine-client.js";
type Binding = {binding:{id:string};client:CanvasEngineClient};

/** Renewable reservation for a registered batch, distinct from resource holds.
 * Renewals cannot outlive an explicit release; a crashed worker expires on the gateway. */
export async function holdEngineBatchQueue(bindings:Iterable<Binding>,refreshMs=20_000){
    const groups=new Map<string,Binding>();
    for(const item of bindings)groups.set(item.binding.id,item);
    // Start only after a real manifest exists. Old gateways can still provide
    // legacy journaling, but are not claimed to protect against interleaving.
    const held:Binding[]=[];
    for(const item of groups.values())if(await item.client.renewCanvasBatch(item.binding.id).catch(()=>false))held.push(item);
    const localReleases=held.map(item=>registerBatchChannel(item.client.batchGatewayBase(),item.binding.id));
    let closed=false,flight:Promise<unknown>|undefined,releaseFlight:Promise<void>|undefined;
    const timer=setInterval(()=>{
        if(closed||flight)return;
        flight=Promise.all(held.map(item=>item.client.renewCanvasBatch(item.binding.id).catch(()=>false))).finally(()=>{flight=undefined;});
    },refreshMs);timer.unref?.();
    return { protectedIds:new Set(held.map(row=>row.binding.id)), release:()=>{
        if(releaseFlight)return releaseFlight;
        closed=true;clearInterval(timer);
        releaseFlight=(async()=>{await flight;await Promise.all(held.map(item=>item.client.releaseCanvasBatch(item.binding.id).catch(()=>false)));for(const release of localReleases)release();})();
        return releaseFlight;
    }};
}
