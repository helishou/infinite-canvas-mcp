const mediaKey = /^(image|video|audio|file|video-reference|audio-reference):/;

export function collectStorageKeys(value: unknown): string[] {
    const keys = new Set<string>();
    const stack: Array<Iterator<unknown>> = [[value].values()];
    while (stack.length) {
        const step = stack[stack.length - 1].next();
        if (step.done) {
            stack.pop();
            continue;
        }
        const next = step.value;
        if (typeof next === "string") {
            if (mediaKey.test(next)) keys.add(next);
        } else if (next && typeof next === "object") {
            // Some records list storageKey after other fields. Keep the established
            // precedence so the first encounter determines manifest order.
            if ("storageKey" in next && typeof next.storageKey === "string" && mediaKey.test(next.storageKey)) {
                keys.add(next.storageKey);
            }
            stack.push((Array.isArray(next) ? next : Object.values(next)).values());
        }
    }
    return [...keys];
}
