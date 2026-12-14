import type { ProductionCompilationService } from "../src/drama/compilation.js";

/** A busy CI host can spend longer starting workers than the previous whole
 * polling window. Wait on settlement and check the exact durable operation. */
export async function waitForCompilation(jobs: ProductionCompilationService, id: string, owner: string, operationId: string) {
    for (;;) {
        const receipt = jobs.getCompilation(id, owner, operationId);
        if (receipt.status !== "queued" && receipt.status !== "running") return receipt;
        await new Promise<void>(resolve => {
            const previous = jobs.onSettled;
            jobs.onSettled = settledId => {
                jobs.onSettled = previous;
                previous?.(settledId);
                resolve();
            };
        });
    }
}
