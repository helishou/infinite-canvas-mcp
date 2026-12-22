import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

export type HermesRoute = { endpoint: URL; key: Buffer };
export type Ack = "accepted" | "duplicate" | "ignored" | "retry";
const local = (h: string) => ["localhost", "127.0.0.1", "[::1]"].includes(h);
export function publicV4(ip: string): boolean {
    if (isIP(ip) !== 4) return false;
    const [a,b,c] = ip.split(".").map(Number);
    return !(a===0 || a===10 || a===127 || a>=224 || a===100 && b>=64 && b<=127 || a===169 && b===254 ||
        a===172 && b>=16 && b<=31 || a===192 && (b===168 || b===0 && (c===0 || c===2) || b===88 && c===99) ||
        a===198 && (b===18 || b===19 || b===51 && c===100) || a===203 && b===0 && c===113);
}
export function readHermesRoute(env: NodeJS.ProcessEnv): HermesRoute|undefined {
    if (env.CANVAS_HERMES_WEBHOOK_ENABLED !== "true") return;
    const raw=env.CANVAS_HERMES_WEBHOOK_URL || "", secret=env.CANVAS_HERMES_WEBHOOK_SECRET || "";
    let endpoint: URL;
    try { endpoint=new URL(raw); } catch { throw new Error("invalid_endpoint"); }
    const h=endpoint.hostname;
    if (!/^https?:$/.test(endpoint.protocol) || /[?#\\]/.test(raw) || endpoint.username || endpoint.password ||
        !/^\/(?:p\/[A-Za-z0-9_-]+\/)?webhooks\/[A-Za-z0-9_-]+$/.test(endpoint.pathname) ||
        !local(h) && (endpoint.protocol!=="https:" || isIP(h)===4 && !publicV4(h) || h.includes(":") || h.endsWith(".") ||
            !h.includes(".") || h.endsWith(".localhost") || h.endsWith(".local"))) throw new Error("invalid_endpoint");
    const encoded=secret.startsWith("whsec_") ? secret.slice(6) : undefined;
    const key=encoded===undefined ? Buffer.from(secret,"utf8") : Buffer.from(encoded,"base64");
    if (key.length<16 || (encoded!==undefined && key.toString("base64")!==encoded) ||
        secret==="INSECURE_NO_AUTH" || !key.some(b=>b>32)) throw new Error("invalid_signing_key");
    return {endpoint,key};
}
// Standard Webhooks, accepted by Hermes routes with signature: generic.
// The receiver authenticates the delivery ID as well as the timestamp and exact bytes.
export function hermesHeaders(key: Buffer, id: string, timestamp: string, body: Buffer) {
    return {"content-type":"application/json","content-length":String(body.length),"webhook-id":id,
        "webhook-timestamp":timestamp,"webhook-signature":"v1,"+createHmac("sha256",key).update(id+"."+timestamp+".").update(body).digest("base64")};
}
export async function sendHermesNotice(route:HermesRoute,id:string,body:Buffer,signal:AbortSignal): Promise<{ack:Ack;code:number}> {
    // A fixed administrator-owned URL only; never connect to DNS-selected LAN, link-local or metadata hosts.
    // Resolve once per connect, then pin the validated address into the socket; TLS still checks the original name.
    const url=route.endpoint;
    const lookupPinned: NonNullable<http.RequestOptions["lookup"]> = (host,_options,callback) => {
        if(host==="localhost") return callback(null,"127.0.0.1",4);
        void lookup(host,{family:4,all:true}).then(rows=>{
            if(!rows.length || !rows.every(row=>publicV4(row.address))) throw new Error("forbidden_destination");
            callback(null,rows[0].address,4);
        }).catch(()=>callback(new Error("destination_unavailable"),"",4));
    };
    return new Promise((resolve,reject)=>{
        const req=(url.protocol==="https:" ? https : http).request(url,{
            method:"POST", headers:hermesHeaders(route.key,id,String(Math.floor(Date.now()/1000)),body),
            family:url.hostname==="[::1]"?6:4,lookup:lookupPinned,agent:false,
            signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])
        },res=>{
            const code=res.statusCode||0;
            // Never follow redirects or trust a generic 2xx, including an ignored/filtered event.
            if(code!==200 && code!==202){res.destroy();resolve({ack:"retry",code});return;}
            const chunks:Buffer[]=[];let bytes=0;
            res.on("data",(c:Buffer)=>{bytes+=c.length;if(bytes>4096){res.destroy();resolve({ack:"retry",code});}else chunks.push(c);});
            res.on("error",reject);
            res.on("end",()=>{
                let reply;try{reply=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{}
                const ack:Ack=code===200 && reply?.status==="ignored" ? "ignored" :
                    reply?.delivery_id!==id ? "retry" : code===202 && reply?.status==="accepted" ? "accepted" :
                    code===200 && reply?.status==="duplicate" ? "duplicate" : "retry";
                resolve({ack,code});
            });
        });
        req.on("error",reject);req.end(body);
    });
}
