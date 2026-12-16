import { bindEntityPictureToNode } from "@/lib/production/subject-picture-binding";
import { editEpisodeProduction, fetchEpisodeProduction } from "@/services/backend-api";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

export type CharacterEdit = { title: string } & Required<Pick<CanvasNodeMetadata,
    "characterName" | "characterDescription" | "characterImages" | "characterPrimaryIndex" |
    "characterVoiceUrl" | "characterVoiceName" | "characterVoiceDescription" | "characterVoiceStorageKey" |
    "characterVoiceAssetId" | "characterAliases" | "characterRole"
>>;
export type SceneEdit = { title: string; sceneName: string; sceneDescription: string; sceneColorCardPrompt: string }
    & Pick<CanvasNodeMetadata, "sceneImage" | "sceneColorCard" | "sceneColorPalette">;
export type PropEdit = { title: string; propName: string; propDescription: string } & Pick<CanvasNodeMetadata, "propImage">;
export type EntityDrop = { type: "image" | "audio"; url: string; storageKey?: string; name?: string; mimeType?: string };

/** Dragging appends an outfit, fills an empty scene, or replaces the prop. Only characters accept voice drops. */
export function dropEntityResource(node: CanvasNodeData, ref: EntityDrop): CanvasNodeData {
    if (!ref.url && !(node.type === CanvasNodeType.Prop && ref.type === "image" && ref.storageKey)) return node;
    const metadata = { ...node.metadata };
    if (ref.type === "audio") {
        if (node.type !== CanvasNodeType.Character) return node;
        metadata.characterVoiceUrl = ref.url;
        metadata.characterVoiceName = ref.name;
        metadata.characterVoiceStorageKey = ref.storageKey;
        metadata.characterVoiceAssetId = undefined;
    } else {
        const image = { url: ref.url, storageKey: ref.storageKey, width: 0, height: 0, bytes: 0, mimeType: ref.mimeType || "image/*" };
        switch (node.type) {
            case CanvasNodeType.Character: {
                const images = metadata.characterImages || [];
                metadata.characterImages = [...images, { ...image, name: ref.name || `outfit-${images.length + 1}`, outfit: "", outfitDescription: "" }];
                break;
            }
            case CanvasNodeType.Scene:
                if (metadata.sceneImage) return node;
                metadata.sceneImage = { ...image, name: ref.name || "scene" };
                break;
            case CanvasNodeType.Prop: {
                const previous = metadata.propImage;
                metadata.propImage = {
                    ...image,
                    name: ref.name || metadata.propName || node.title || "道具",
                    width: previous?.width || node.width,
                    height: previous?.height || node.height,
                    bytes: previous?.bytes || 0,
                    mimeType: ref.mimeType || previous?.mimeType || "image/*",
                };
                break;
            }
            default: return node;
        }
    }
    return { ...node, metadata };
}

export function applyCharacterEdit(node: CanvasNodeData, patch: CharacterEdit): CanvasNodeData {
    const { title, ...fields } = patch;
    return {
        ...node,
        title,
        metadata: {
            ...node.metadata,
            ...fields,
            characterVoiceUrl: patch.characterVoiceUrl || undefined,
            characterVoiceName: patch.characterVoiceName || undefined,
            characterVoiceDescription: patch.characterVoiceDescription || undefined,
            characterVoiceStorageKey: patch.characterVoiceStorageKey || undefined,
            characterVoiceAssetId: patch.characterVoiceAssetId || undefined,
            characterRole: patch.characterRole || undefined,
        },
    };
}

function applyPictureEdit(node: CanvasNodeData, patch: SceneEdit | PropEdit): CanvasNodeData {
    const metadata = { ...node.metadata };
    if ("sceneName" in patch) {
        metadata.sceneName = patch.sceneName;
        metadata.sceneDescription = patch.sceneDescription;
        metadata.sceneImage = patch.sceneImage;
        metadata.sceneColorCard = patch.sceneColorCard;
        metadata.sceneColorPalette = patch.sceneColorPalette;
        metadata.sceneColorCardPrompt = patch.sceneColorCardPrompt;
    } else {
        metadata.propName = patch.propName;
        metadata.propDescription = patch.propDescription;
        if (patch.propImage) metadata.propImage = patch.propImage;
        else delete metadata.propImage;
    }
    return { ...node, title: patch.title, metadata };
}

const mediaKey = (image: CanvasNodeMetadata["sceneImage"]) => image?.storageKey || image?.url || "";

/** For formal episode edits, bind the Subject before changing the canvas. Apply to the latest node after awaiting the receipt. */
export async function savePictureEntityEdit(
    projectId: string,
    node: CanvasNodeData,
    patch: SceneEdit | PropEdit,
    update: (apply: (current: CanvasNodeData) => CanvasNodeData) => void,
    flush: (projectId: string) => Promise<void>,
) {
    const scene = "sceneName" in patch;
    const kind = scene ? CanvasNodeType.Scene : CanvasNodeType.Prop;
    if (node.type !== kind) return;
    const entity = node.metadata?.productionEntity;
    const formal = entity?.ownerKind === "episode" && entity.ownerId && entity.kind === kind && entity.entityId;
    const previous = scene ? node.metadata?.sceneImage : node.metadata?.propImage;
    const next = scene ? patch.sceneImage : patch.propImage;
    if (formal && mediaKey(previous) !== mediaKey(next)) {
        if (!projectId) throw new Error(scene ? "正式场景图片缺少制作归属，无法同步引用绑定" : "正式道具图片缺少制作归属，无法同步引用绑定");
        const current = (await fetchEpisodeProduction(entity.ownerId)).production;
        const operation = bindEntityPictureToNode(
            current.draft.director?.source as Record<string, unknown> | undefined,
            entity.ownerKind, entity.ownerId, kind, entity.entityId, projectId, node.id,
        );
        if (operation) await editEpisodeProduction(entity.ownerId, current.revision, [operation]);
    }
    update(current => applyPictureEdit(current, patch));
    if (formal && projectId) await flush(projectId);
}
