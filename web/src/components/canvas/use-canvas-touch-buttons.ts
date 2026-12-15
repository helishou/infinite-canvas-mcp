import { useEffect, useRef } from "react";
import { TOUCH_DRAG_THRESHOLD } from "@/lib/canvas/canvas-gesture";

// Chromium may skip the first compatibility click after a canvas drag.
// Activate a stationary single tap once, without taking over scroll, mouse,
// or keyboard actions. Only opt in controls with immediate tap semantics.
export function useCanvasTouchButtons(selector = "button") {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const container = ref.current;
        if (!container) return;
        let start: Touch | undefined;
        let confirmed: HTMLButtonElement | null = null;
        const begin = (event: TouchEvent) => {
            confirmed = null;
            start = event.touches.length === 1 ? event.touches[0] : undefined;
        };
        const cancel = () => {
            start = undefined;
            confirmed = null;
        };
        const move = (event: TouchEvent) => {
            const point = event.changedTouches[0];
            if (!start || !point || point.identifier !== start.identifier || Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) > TOUCH_DRAG_THRESHOLD) start = undefined;
        };
        const end = (event: TouchEvent) => {
            move(event);
            if (!start || event.touches.length || !event.cancelable) return;
            start = undefined;
            const button = (event.target as Element).closest<HTMLButtonElement>(selector);
            if (!button || button.disabled || !container.contains(button)) return;
            event.preventDefault();
            confirmed = button;
            button.click();
        };
        // A device may still deliver a compatibility click after touchend.
        const ignoreDuplicate = (event: MouseEvent) => {
            if ((event as PointerEvent).pointerType !== "touch" || !confirmed?.contains(event.target as Node)) return;
            event.preventDefault();
            event.stopPropagation();
        };
        container.addEventListener("click", ignoreDuplicate, true);
        container.addEventListener("touchstart", begin, { passive: true });
        container.addEventListener("touchmove", move, { passive: true });
        container.addEventListener("touchend", end, { passive: false });
        container.addEventListener("touchcancel", cancel, { passive: true });
        return () => {
            container.removeEventListener("click", ignoreDuplicate, true);
            container.removeEventListener("touchstart", begin);
            container.removeEventListener("touchmove", move);
            container.removeEventListener("touchend", end);
            container.removeEventListener("touchcancel", cancel);
        };
    }, [selector]);
    return ref;
}
