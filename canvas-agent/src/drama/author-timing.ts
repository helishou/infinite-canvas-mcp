/** Read-only timing projection. Formal frame counts use the declared rational
 * FPS; legacy millisecond fields are never frame counts. Folder sources
 * declare seconds authority, retaining canonical fractional seconds. */
type Row=Record<string,unknown>;
const positive=(value:unknown):number|undefined=>{
    if(typeof value!=="number"&&typeof value!=="string"||typeof value==="string"&&!value.trim())return;
    const n=Number(value);return Number.isFinite(n)&&n>0?n:undefined;
};
export function authorFps(source?:Row|null):number{
    return (positive(source?.fps_num)??24)/(positive(source?.fps_den)??1);
}
export function authorDurationSeconds(row:Row|undefined|null,source?:Row|null,rate=authorFps(source)):number{
    if(!row)return 0;
    const seconds=positive(row.duration_seconds)??positive(row.duration);
    if(source?.durationAuthority==="seconds"&&seconds!==undefined)return seconds;
    const frames=positive(row.duration_frames);
    if(frames!==undefined&&Number.isFinite(rate)&&rate>0)return frames/rate;
    const ms=positive(row.durationMs);
    return ms!==undefined?ms/1000:seconds??0;
}
export function authorDurationFrames(row:Row|undefined|null,source?:Row|null,rate=authorFps(source)):number{
    return authorDurationSeconds(row,source,rate)*rate;
}
