import { inferReferenceRole } from "@basketikun/canvas-agent/reference-contract";

/** Production policy scopes archived media by its authored use, not only its bytes or regenerated binding ID. */
export function referencePolicyMediaKey(binding: Record<string, unknown>) {
    const key = String(binding.storageKey || "").trim();
    if (!key) return "";
    const usage = ["first_frame", "last_frame"].includes(String(binding.usage)) ? binding.usage : "reference";
    return JSON.stringify([key, inferReferenceRole(binding), usage, binding.mediaBinding || "", binding.subjectId || "", binding.pictureBindingId || "",
        binding.retentionLevel || "", Array.isArray(binding.picturePurpose) ? [...new Set(binding.picturePurpose)].sort() : []]);
}
