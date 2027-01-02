import localforage from "localforage";
import { getCanvasDraftSessionId } from "@/lib/canvas/canvas-draft-session";
import { canvasDraftPersistence } from "@/lib/canvas/canvas-draft-persistence";

type Draft = { text: string; baseline: string; tab: "shots" | "prompt" | "references" };
const disk = localforage.createInstance({ name: "infinite-canvas", storeName: "studio_prompt_drafts" });
const memory = new Map<string, Draft | null>();
const scoped = (key: string) => JSON.stringify([getCanvasDraftSessionId(), key]);

/** Only unsaved intent, never a second formal prompt. Exact backend/drama/episode/canvas/segment,
 * isolated by the established per-tab draft owner. Reads are never submitted automatically. */
export const studioPromptDrafts = {
    peek(key: string) { return memory.get(scoped(key)) ?? null; },
    async read(key: string) {
        const id = scoped(key);
        if (memory.has(id)) return memory.get(id) ?? null;
        try {
            const value = await disk.getItem<Draft>(id);
            if (!memory.has(id)) memory.set(id, value);
            return memory.get(id) ?? null;
        } catch { return null; }
    },
    write(key: string, value: Draft) {
        const id = scoped(key);
        memory.set(id, value);
        void canvasDraftPersistence.save({ key: id, label: "制作台未保存提示词", record: value, write: () => disk.setItem(id, value) }).catch(() => {});
    },
    clear(key: string) {
        const id = scoped(key);
        memory.set(id, null);
        void canvasDraftPersistence.save({ key: id, label: "制作台提示词草稿", record: null, write: () => disk.removeItem(id) }).catch(() => {});
    },
    confirm(key: string, written: string) {
        const draft = this.peek(key);
        if (!draft || draft.text === written) this.clear(key);
        else this.write(key, { ...draft, baseline: written });
    },
};
