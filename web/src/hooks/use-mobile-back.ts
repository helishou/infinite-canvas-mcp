import { useEffect, useRef, type RefObject } from "react";

// Browser Back and Android's platform close signal are separate. Neither needs a
// synthetic history entry: the real route, forward list and router blockers stay intact.
type Watcher = EventTarget & { destroy(): void };
type BackWindow = Window & {
    navigation?: EventTarget & { currentEntry: { index: number } | null };
    CloseWatcher?: new () => Watcher;
};
type Traverse = Event & { navigationType: string; destination: { index: number; sameDocument: boolean } };
// A canvas sits over the shot editor, and a node panel can have its own open tool.
const priority = { editor: 0, canvas: 1, panel: 2, tool: 3 };
type Layer = { kind: keyof typeof priority; close: () => void };
const layers = new Set<Layer>();

function dismissTop() {
    const focus = document.activeElement;
    if (focus instanceof HTMLElement && focus.closest(".ant-select-open")) {
        focus.blur();
        return;
    }
    // Ant dialogs can be portalled outside the canvas. Use their own cancel
    // affordance rather than broadcasting Escape to unrelated active editors.
    const dialogs = document.querySelectorAll<HTMLElement>(".ant-modal-wrap, .ant-drawer-open");
    const dialog = Array.from(dialogs).filter(el => el.getClientRects().length && !el.closest("[inert]"))
        .sort((a, b) => Number.parseInt(getComputedStyle(a).zIndex) - Number.parseInt(getComputedStyle(b).zIndex)).at(-1);
    if (dialog) {
        dialog.querySelector<HTMLButtonElement>(".ant-modal-close, .ant-drawer-close")?.click();
        return;
    }
    let top: Layer | undefined;
    for (const layer of layers) {
        if (!top || priority[layer.kind] >= priority[top.kind]) top = layer;
    }
    top?.close();
}

function listen(win: BackWindow) {
    const { navigation, CloseWatcher } = win;
    const navigate = (event: Event) => {
        const { navigationType, destination } = event as Traverse;
        if (event.defaultPrevented || !event.cancelable || navigationType !== "traverse" || !destination.sameDocument) return;
        if (destination.index + 1 !== navigation?.currentEntry?.index) return;
        event.preventDefault();
        dismissTop();
    };
    navigation?.addEventListener("navigate", navigate);

    // Android can issue Back on the first entry too. Escape already has its
    // own keyboard handlers and must never collapse the hosted canvas.
    let watcher: Watcher | undefined;
    let rearm: number | undefined;
    const arm = () => {
        if (!CloseWatcher || !layers.size) return;
        watcher = new CloseWatcher();
        watcher.addEventListener("close", () => {
            dismissTop();
            arm();
        });
    };
    const keyboard = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || !watcher) return;
        watcher.destroy();
        watcher = undefined;
        rearm = win.setTimeout(arm, 0);
    };
    arm();
    win.addEventListener("keydown", keyboard, true);
    function cleanup() {
        win.clearTimeout(rearm);
        watcher?.destroy();
        navigation?.removeEventListener("navigate", navigate);
        win.removeEventListener("keydown", keyboard, true);
    }
    return cleanup;
}

let stop: (() => void) | undefined;
export function useMobileBack(open: boolean, close: () => void, kind: Layer["kind"] = "tool", control?: RefObject<HTMLElement | null>) {
    const current = useRef(close);
    current.current = close;
    useEffect(() => {
        if (!open) return;
        const media = window.matchMedia(kind === "editor" ? "(max-width: 940px)" : "(pointer: coarse), (max-width: 767px)");
        const layer = { kind, close: () => current.current() };
        const remove = () => {
            layers.delete(layer);
            if (!layers.size) { stop?.(); stop = undefined; }
        };
        const sync = () => {
            // Embedded drawers can keep a hidden shot editor mounted after they close.
            if (!media.matches || control && !control.current?.getClientRects().length) return remove();
            layers.add(layer);
            stop ??= listen(window);
        };
        sync();
        media.addEventListener("change", sync);
        return () => { media.removeEventListener("change", sync); remove(); };
    }, [open, kind, control]);
}
