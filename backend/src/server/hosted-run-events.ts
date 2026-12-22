import type {Request,Response} from "express";
import type {BackendEventBus} from "../events.js";
import type {readHostedRunNotices} from "../drama/hosted-run-notices.js";

export function parseHostedCursor(value: unknown): number {
    if (value === undefined) return 0;
    if (typeof value!=="string" || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw Object.assign(new Error("事件游标必须是非负整数"),{code:"INVALID_INPUT"});
    return Number(value);
}
/** Subscriber-driven, read-only delivery. No timer polls a model, task, or provider. */
export function streamHostedRunEvents(req:Request,res:Response,events:BackendEventBus,episodeId:string,runId:string,
    read:(after:number)=>ReturnType<typeof readHostedRunNotices>,after:number) {
    let cursor=after,closed=false,backpressure=false,draining=false;
    // Validate run scope and cursor before committing SSE headers.
    read(cursor);
    res.set({"Content-Type":"text/event-stream","Cache-Control":"no-store","Connection":"keep-alive","X-Accel-Buffering":"no"}).flushHeaders();
    const pump=() => {
        if (closed || backpressure || draining) return;
        draining=true;
        try {
            const page=read(cursor);
            for (const notice of page.events) {
                cursor=notice.cursor;
                if (!res.write(`id: ${cursor}\nevent: production.hosted.notice\ndata: ${JSON.stringify(notice)}\n\n`)) {
                    backpressure=true; res.once("drain",resume); break;
                }
            }
            if (page.hasMore && !backpressure) setImmediate(pump);
        } catch { cleanup();res.end(); }
        finally { draining=false; }
    };
    const resume=()=>{backpressure=false;pump();};
    const unsubscribe=events.subscribe(e=>{
        if(e.type==="production.hosted.notice" && e.entityId===episodeId && (e.payload as {runId?:string}|null)?.runId===runId) pump();
    });
    const timer=setInterval(()=>{if(!closed&&!backpressure)res.write(": heartbeat\n\n");},15_000);
    timer.unref?.();
    function cleanup() {
        if (closed) return; closed=true; unsubscribe();clearInterval(timer);res.off("drain",resume);
    }
    res.once("close",cleanup);res.once("error",cleanup);
    res.write(": subscribed\n\n");pump();
}
