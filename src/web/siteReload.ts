import { useCallback, useEffect, useRef } from 'react';

// A page shown once per site can change Pi-holes of another site it is also
// shown for. Returns a function that makes those other copies read again.
const copies = new Set<() => void>();

export function useReloadOtherSites(reload: () => void): () => void {
  const latest = useRef(reload);
  useEffect(() => {
    latest.current = reload;
  }, [reload]);
  const own = useCallback(() => { latest.current(); }, []);
  useEffect(() => {
    copies.add(own);
    return () => {
      copies.delete(own);
    };
  }, [own]);
  return useCallback(() => {
    for (const copy of copies) if (copy !== own) copy();
  }, [own]);
}
