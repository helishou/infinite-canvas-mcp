import { setImmediate as yieldTurn } from "node:timers/promises";
import type { BackendDatabase, RuntimeTask } from "../db.js";

const KINDS = ["canvas-image", "canvas-text", "canvas-audio", "direct-audio"] as const;
type Kind = (typeof KINDS)[number];

/** Snapshot only scalar identities before any startup worker or new request can create a task.
 * Keep the normal (first page) fast path. Each overflow lane waits for the real dispatch
 * promise before admitting the next task; a stalled TTS can't block text or image recovery. */
export function nonvideoStartupBacklog(db: BackendDatabase, dispatched: ReadonlySet<string>) {
    const ids = db.db.prepare(`SELECT id,kind FROM tasks WHERE kind IN (?,?,?,?) AND status IN ('queued','running')
        ORDER BY created_at,id`).all(...KINDS) as {id: string; kind: Kind}[];
    const lanes = new Map(KINDS.map(kind => [kind, [] as string[]]));
    for (const row of ids) if (!dispatched.has(row.id)) lanes.get(row.kind)!.push(row.id);
    const controller = new AbortController();
    return {
        stop: () => controller.abort(),
        async run(resume: (task: RuntimeTask) => Promise<unknown> | void, onError: (id: string, error: unknown) => void) {
            await Promise.all([...lanes].map(async ([kind,items]) => {
                for (const id of items) {
                    await yieldTurn();
                    if (controller.signal.aborted) return;
                    try {
                        const task = db.getTask(id);
                        if (task?.kind === kind && (task.status === "queued" || task.status === "running"))
                            await resume(task);
                    } catch (error) { onError(id, error); }
                }
            }));
        },
    };
}
