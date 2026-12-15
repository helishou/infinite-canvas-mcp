const inFlightRequests = new Map<string, { promise: Promise<unknown>; refreshKey?: string | symbol }>();

/** Ordinary reads join the latest request. A new refresh key supersedes it without cancelling existing consumers. */
export function coalesceInFlightRequest<T>(key: string, start: () => Promise<T>, refreshKey?: string | symbol): Promise<T> {
    const existing = inFlightRequests.get(key);
    if (existing && (refreshKey === undefined || existing.refreshKey === refreshKey)) return existing.promise as Promise<T>;

    let pending: Promise<T>;
    try {
        pending = Promise.resolve(start());
    } catch (error) {
        pending = Promise.reject(error);
    }
    const promise = pending.finally(() => {
        // A superseded request still resolves for its original readers only.
        if (inFlightRequests.get(key)?.promise === promise) inFlightRequests.delete(key);
    });
    inFlightRequests.set(key, { promise, refreshKey });
    return promise;
}
