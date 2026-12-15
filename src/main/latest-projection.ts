/** Coalesce notifications before materializing a presentation snapshot. Never
 * use this for authority or a durable receipt: every accepted operation still
 * needs its own completion. At most one presentation read is in flight. */
export function latestProjection<T>(read: () => Promise<T>, publish: (value: T) => void, failed: () => void): () => void {
  let revision = 0;
  let draining = false;
  const drain = async (): Promise<void> => {
    try {
      for (;;) {
        const current = revision;
        try {
          const value = await read();
          if (current === revision) publish(value);
        } catch {
          if (current === revision) failed();
        }
        if (current === revision) return;
      }
    } finally { draining = false; }
  };
  return () => {
    revision++;
    if (draining) return;
    draining = true;
    queueMicrotask(() => void drain());
  };
}
