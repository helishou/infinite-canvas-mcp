// Public native V17 model-detail fixture: geometry from the gateway's
// validated author-configured size derivation, not a Canvas conversion formula.
const horizontal = [
    ["480p", 864, 480, 0.4, 864, 480],
    ["720p", 1280, 736, 0.9, 1280, 736],
    ["900p", 1600, 896, 1.5, 1664, 928],
    ["1080p", 1920, 1088, 2, 1920, 1088],
] as const;
export const nativeV17VideoSize = () => ({
    mode: "native_h3_megapixels", input: "size", geometry_field_ids: ["megapixels", "aspect_ratio"],
    tiers: horizontal.flatMap(([tier, w, h, megapixels, ew, eh]) => [
        { tier, aspect_ratio: "16:9", width: w, height: h, megapixels, estimated_width: ew, estimated_height: eh },
        { tier, aspect_ratio: "9:16", width: h, height: w, megapixels, estimated_width: eh, estimated_height: ew },
    ]),
});
export const nativeV17ModelDetail = () => ({
    id: "custom/南风V17.json", capability: "video", run_target: "local",
    fields: [
        { id: "aspect_ratio", node: "nf_v17", input: "画面比例", name: "画面比例", type: "dropdown", default: "21:9 (Ultrawide)",
            options: ["原图比例", "1:1 (Square)", "9:16 (Portrait Widescreen)", "16:9 (Widescreen)", "21:9 (Ultrawide)"], role: "aspect_ratio" },
        { id: "steps", node: "nf_v17", input: "采样步数", name: "步数", type: "number", default: 10, role: "steps" },
    ],
    standard_params: { roles: [{ role: "size_option", bound: false }, { role: "aspect_ratio", field: "aspect_ratio", bound: true }] },
    media_inputs: { images: [], videos: [], audios: [] },
    video_size: nativeV17VideoSize(),
});
