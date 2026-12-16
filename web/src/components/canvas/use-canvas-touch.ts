import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { TOUCH_DRAG_THRESHOLD } from "@/lib/canvas/canvas-gesture";
import type { ViewportTransform } from "@/types/canvas";
import type { ViewportChangeOptions } from "./infinite-canvas";

type Contact = ReactPointerEvent<HTMLDivElement>;
type Point = Pick<Contact, "clientX" | "clientY">;

function cameraAnchor(first: Point, second: Point, surface: DOMRect, view: ViewportTransform) {
    const x = (first.clientX + second.clientX) / 2 - surface.left;
    const y = (first.clientY + second.clientY) / 2 - surface.top;
    const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
    return { x, y, distance, view, surface };
}

type Gesture = {
    start: Contact;
    points: Map<number, Point>;
    mode: "pending" | "drag" | "camera" | "finished";
    camera?: ReturnType<typeof cameraAnchor>;
};

export function useCanvasTouch({
    active, tool, viewportRef, onViewportChange, onCanvasDeselect, onCanvasMouseDown, onTouchNodeDrag, onCancelTouchDrag,
}: {
    active: boolean;
    tool: "pan" | "select";
    viewportRef: RefObject<ViewportTransform>;
    onViewportChange: (view: ViewportTransform, options?: ViewportChangeOptions) => void;
    onCanvasDeselect?: () => void;
    onCanvasMouseDown?: (event: Contact) => void;
    onTouchNodeDrag?: (event: Contact, nodeId: string) => boolean;
    onCancelTouchDrag?: () => void;
}) {
    const gesture = useRef<Gesture | null>(null);
    const finishCamera = useCallback(() => {
        if (gesture.current?.mode === "camera") onViewportChange(viewportRef.current, { live: false });
    }, [onViewportChange, viewportRef]);

    useEffect(() => {
        const reset = () => {
            finishCamera();
            gesture.current = null;
        };
        if (!active) reset();
        window.addEventListener("blur", reset);
        return () => window.removeEventListener("blur", reset);
    }, [active, finishCamera]);

    const onPointerDownCapture = (event: Contact) => {
        if (!active || event.pointerType !== "touch") return;
        const target = event.target as Element;
        if (!event.currentTarget.contains(target) || target.closest("[data-canvas-node-panel],[data-canvas-node-toolbar],[data-connection-create-menu]")) return;
        if (!gesture.current) {
            if (!target.closest("[data-node-id]") && target.closest("button,input,textarea,select,[data-canvas-no-zoom],[data-connection-id]")) return;
            gesture.current = { start: event, points: new Map(), mode: "pending" };
        }
        const state = gesture.current;
        state.points.set(event.pointerId, event);
        if (state.points.size !== 2 || state.mode === "finished") return;

        // A second contact takes ownership. Discard previews rather than committing
        // a moved node or creating a connection under one of the fingers.
        if (state.mode === "drag") onCancelTouchDrag?.();
        const [a, b] = state.points.values();
        state.camera = cameraAnchor(a, b, event.currentTarget.getBoundingClientRect(), viewportRef.current);
        state.mode = "camera";
        for (const id of state.points.keys()) event.currentTarget.setPointerCapture(id);
    };

    const onPointerMoveCapture = (event: Contact) => {
        const state = gesture.current;
        if (!state || !state.points.has(event.pointerId) || state.mode === "finished") return;
        const { start, points } = state;
        points.set(event.pointerId, event);
        if (state.mode === "pending") {
            // The corner owns its one-finger resize. Track the contact so a
            // second finger can still take over as a camera gesture.
            if ((start.target as Element).closest("[data-resize-handle]")) return;
            if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) <= TOUCH_DRAG_THRESHOLD) return;
            const nodeId = (start.target as Element).closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
            if (nodeId) {
                if (!onTouchNodeDrag?.(start, nodeId)) return;
                state.mode = "drag";
            } else if (tool === "select") {
                onCanvasMouseDown?.(start);
                state.mode = "drag";
            } else {
                state.camera = cameraAnchor(start, start, event.currentTarget.getBoundingClientRect(), viewportRef.current);
                state.mode = "camera";
            }
            // Capture only after intent is clear: taps must reach the actual control.
            event.currentTarget.setPointerCapture(event.pointerId);
        }
        if (state.mode !== "camera" || !state.camera) return;
        const { x, y, distance, view, surface } = state.camera;
        const [a, b = a] = points.values();
        const now = cameraAnchor(a, b, surface, view);
        const k = distance ? Math.max(0.05, Math.min(5, view.k * now.distance / distance)) : view.k;
        onViewportChange({ x: now.x - (x - view.x) * k / view.k, y: now.y - (y - view.y) * k / view.k, k }, { live: true });
    };

    const end = (event: Contact) => {
        const state = gesture.current;
        if (!state || !state.points.delete(event.pointerId)) return;
        if (state.mode === "pending" && event.type === "pointerup" && !(state.start.target as Element).closest("[data-node-id]")) onCanvasDeselect?.();
        finishCamera();
        // Never reinterpret the remaining finger as a fresh drag.
        state.mode = "finished";
        if (!state.points.size) gesture.current = null;
    };

    return { onPointerDownCapture, onPointerMoveCapture, onPointerUpCapture: end, onPointerCancelCapture: end };
}
