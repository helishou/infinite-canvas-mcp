import {createHash,randomUUID} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import type {BackendEventBus} from "../events.js";
import {readHermesRoute,sendHermesNotice} from "./hosted-hermes-transport.js";

const ddl=`
CREATE TABLE IF NOT EXISTS hosted_hermes_bridge(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), active INTEGER NOT NULL,
  route_hash TEXT NOT NULL, stream TEXT NOT NULL, scanned INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hosted_hermes_deliveries(
  stream TEXT NOT NULL, notice_cursor INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, http_status INTEGER,
  PRIMARY KEY(stream,notice_cursor));
CREATE INDEX IF NOT EXISTS hosted_hermes_due ON hosted_hermes_deliveries(stream,state,next_at,notice_cursor);`;
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const safeId=(s:string)=>/^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/.test(s)?s:"ref:"+digest(s);
type NoticeRow={cursor:number;episode_id:string;run_id:string;phase:"blocked"|"completed";payload:string;created_at:string;attempts:number};
function wireBody(row:NoticeRow,id:string) {
    const counts=JSON.parse(row.payload).clipCounts || {};
    const count=(name:string)=>Number.isSafeInteger(counts[name]) && counts[name]>=0 ? counts[name] : 0;
    return Buffer.from(JSON.stringify({schema:"canvas.hosted.notice.v1",event_type:"canvas.hosted."+row.phase,
        delivery_id:id,cursor:row.cursor,occurred_at:row.created_at,episode_id:safeId(row.episode_id),run_id:safeId(row.run_id),
        action:row.phase==="blocked"?"inspect_blockage":"review_completion",
        clips_blocked:count("blocked"),clips_succeeded:count("succeeded")}),"utf8");
}
type Options={env?:NodeJS.ProcessEnv;log?:(status:string,details?:{cursor?:number;httpStatus?:number})=>void;now?:()=>number};
/** One backend owns this SQLite DB via the existing instance lock. Only its process environment can subscribe a route. */
export function startHostedHermes(db:DatabaseSync,events:BackendEventBus,options:Options={}) {
    const log=options.log||(()=>{}),now=options.now||Date.now,off={stop(){}};
    let route:ReturnType<typeof readHermesRoute>;
    try { route=readHermesRoute(options.env||process.env); }
    catch { log("invalid_configuration"); }
    try {
        if (!route) {
            if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_hermes_bridge'").get())
                db.prepare("UPDATE hosted_hermes_bridge SET active=0 WHERE active=1").run();
            return off;
        }
        db.exec(ddl);
        const routeHash=digest(route.endpoint.href);
        const previous=db.prepare("SELECT active,route_hash,stream FROM hosted_hermes_bridge WHERE singleton=1").get();
        const stream=previous?.active===1 && previous.route_hash===routeHash ? String(previous.stream) : randomUUID();
        if(stream!==previous?.stream) {
            // Explicit new subscription: never forward notices recorded before enablement, those from a disabled
            // interval, or a former destination's queued requests. Keep old receipts for local diagnosis.
            db.prepare(`INSERT OR REPLACE INTO hosted_hermes_bridge(singleton,active,route_hash,stream,scanned)
                SELECT 1,1,?,?,COALESCE(MAX(cursor),0) FROM hosted_run_notices`).run(routeHash,stream);
        }
        const dst=route,abort=new AbortController();
        let stopped=false,running=false,kicked=false,timer:ReturnType<typeof setTimeout>|undefined;
        const scan=db.prepare(`SELECT cursor,phase FROM hosted_run_notices WHERE cursor >
            (SELECT scanned FROM hosted_hermes_bridge WHERE singleton=1 AND stream=?) ORDER BY cursor LIMIT 64`);
        const next=db.prepare(`SELECT n.*,d.attempts FROM hosted_hermes_deliveries d JOIN hosted_run_notices n ON n.cursor=d.notice_cursor
            WHERE d.stream=? AND d.state='pending' AND d.next_at<=? ORDER BY d.notice_cursor LIMIT 1`);
        const save=db.prepare("UPDATE hosted_hermes_deliveries SET state=?,attempts=attempts+1,next_at=?,http_status=? WHERE stream=? AND notice_cursor=?");
        const minimum=db.prepare("SELECT MIN(next_at) n FROM hosted_hermes_deliveries WHERE stream=? AND state='pending'");
        const ingest=()=>{
            const rows=scan.all(stream);if(!rows.length)return false;
            db.exec("BEGIN IMMEDIATE");
            try {
                const insert=db.prepare("INSERT OR IGNORE INTO hosted_hermes_deliveries(stream,notice_cursor) VALUES(?,?)");
                for(const n of rows)if(n.phase==="blocked"||n.phase==="completed")insert.run(stream,n.cursor);
                db.prepare("UPDATE hosted_hermes_bridge SET scanned=? WHERE singleton=1 AND stream=?").run(rows.at(-1)!.cursor,stream);
                db.exec("COMMIT");
            }catch(e){db.exec("ROLLBACK");throw e;}
            return rows.length===64;
        };
        const schedule=(ms:number)=>{
            if(stopped)return;
            if(timer)clearTimeout(timer);
            timer=setTimeout(()=>{timer=undefined;void pump();},ms);timer.unref();
        };
        const wake=()=>{if(running)kicked=true;else schedule(0);};
        const pump=async()=>{
            if(stopped||running)return;running=true;kicked=false;
            let wait=30_000;
            try {
                const more=ingest();
                for(let i=0;i<8&&!stopped;i++){
                    const row=next.get(stream,now()) as unknown as NoticeRow|undefined;if(!row)break;
                    const id="cv_"+stream+"_"+row.cursor;
                    let ack:"accepted"|"duplicate"|"ignored"|"retry"="retry",code=0;
                    try {({ack,code}=await sendHermesNotice(dst,id,wireBody(row,id),abort.signal));}catch{}
                    if(stopped)return;
                    const nextAt=ack==="retry"?now()+Math.min(3_600_000,1000*2**Math.min(row.attempts,12)):0;
                    save.run(ack==="retry"?"pending":ack,nextAt,code||null,stream,row.cursor);
                    if(ack==="ignored" || (ack==="retry" && (row.attempts<2 || (row.attempts+1)%12===0)))
                        log(ack==="ignored"?"filtered_by_gateway":"retry_scheduled",{cursor:row.cursor,httpStatus:code});
                }
                const due=minimum.get(stream)?.n;
                wait=more?0:due==null?30_000:Math.max(0,Math.min(30_000,Number(due)-now()));
            }catch{log("local_outbox_unavailable");}
            finally{running=false;if(!stopped)schedule(kicked?0:wait);}
        };
        const unsubscribe=events.subscribe(e=>{if(e.type==="production.hosted.notice")wake();});
        schedule(0);
        return {stop(){if(stopped)return;stopped=true;unsubscribe();if(timer)clearTimeout(timer);abort.abort();}};
    } catch {log("local_outbox_unavailable");return off;}
}
