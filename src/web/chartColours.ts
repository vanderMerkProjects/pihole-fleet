// Stable colour slots for chart series that come and go (such as the busiest
// clients): a series keeps the slot it had in the previous render, and a new
// series takes the lowest free slot (new series in key order). So a colour
// never moves to another series while that series is still shown.
export function assignSlots(previous: ReadonlyMap<string, number>, keys: readonly string[], slots: number): Map<string, number> {
  const next = new Map<string, number>();
  for (const key of keys) {
    const slot = previous.get(key);
    if (slot !== undefined && slot < slots) next.set(key, slot);
  }
  const used = new Set(next.values());
  let free = 0;
  for (const key of [...keys].filter((k) => !next.has(k)).sort()) {
    while (used.has(free)) free++;
    // More series than slots: share the last one rather than invent a colour.
    const slot = Math.min(free, slots - 1);
    next.set(key, slot);
    used.add(slot);
  }
  return next;
}
