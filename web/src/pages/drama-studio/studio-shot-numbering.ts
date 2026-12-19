import { productionShotsInOrder } from "@basketikun/canvas-agent/drama/production-contract";
import type { StudioRow } from "./studio-utterance";

/** Display numbers for an entire episode, independent of Clip membership or persisted shot identity. */
export function studioShotNumbers(shots: readonly StudioRow[]): Map<StudioRow, number> {
    return new Map(productionShotsInOrder(shots).map((shot, index) => [shot, index + 1]));
}
