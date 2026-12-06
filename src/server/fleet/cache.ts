// A short-lived cache of asynchronous results by key. Callers that ask for a
// key while it is loading share that load; a load that fails is not kept, so
// the next caller tries again. Expired entries are dropped as keys are read.

export class TtlCache<V> {
  private readonly entries = new Map<string, { at: number; value: Promise<V> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now
  ) {}

  get(key: string, load: () => Promise<V>): Promise<V> {
    const t = this.now();
    for (const [k, e] of this.entries) {
      if (t - e.at >= this.ttlMs) this.entries.delete(k);
    }
    const hit = this.entries.get(key);
    if (hit) return hit.value;
    const value = load();
    this.entries.set(key, { at: t, value });
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    return value;
  }

  get size(): number {
    return this.entries.size;
  }
}
