/**
 * Share one dependency check between callers. However many requests arrive, at most one check runs
 * at a time, and a reusable result answers every request until it expires. Requests are never
 * refused, so a flood cannot make a platform's own health check fail.
 */
export function shareCheck<T>(check: () => Promise<T>, options: { ttlMs: number; reusable?: (value: T) => boolean }): () => Promise<T> {
  let running: Promise<T> | undefined;
  let last: { value: T; expires: number } | undefined;
  return () => {
    if (last && Date.now() < last.expires) return Promise.resolve(last.value);
    running ??= check().then((value) => {
      last = options.reusable?.(value) ?? true ? { value, expires: Date.now() + options.ttlMs } : undefined;
      return value;
    }).finally(() => { running = undefined; });
    return running;
  };
}
