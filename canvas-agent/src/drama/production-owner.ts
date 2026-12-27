export type ProductionOwner = { kind: "episode" | "canvas" | "scene"; id: string };
export const PRODUCTION_OWNER_ROUTES = {
    episode: "/drama/episodes/:episodeId/production",
    canvas: "/canvas/projects/:episodeId/production",
    scene: "/drama/scenes/:episodeId/production",
} as const;
export const PRODUCTION_EDIT_SUFFIX = "/ops";
export const PRODUCTION_PUBLISH_SUFFIX = "/publish";
export const PRODUCTION_RESTORE_SUFFIX = "/restore";
export const PRODUCTION_PREFLIGHT_SUFFIX = "/preflight";
export const PRODUCTION_RECEIPT_SUFFIX = "/operations/:operationId/receipt";
export function productionOwnerPath(input: ProductionOwner) {
    if (!Object.hasOwn(PRODUCTION_OWNER_ROUTES, input.kind) || typeof input.id !== "string" || !input.id.length) throw new Error("制作工具必须指定 kind:episode/canvas/scene 和 id");
    return PRODUCTION_OWNER_ROUTES[input.kind].replace(":episodeId", encodeURIComponent(input.id));
}
export function productionReceiptPath(base: string, operationId: string) {
    return base + PRODUCTION_RECEIPT_SUFFIX.replace(":operationId", encodeURIComponent(operationId));
}
