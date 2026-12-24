import type { SitesView } from '../shared/types.js';

// The sites to show for a choice: those that still exist, in their usual
// order; the default site when none is left or nothing was chosen yet.
export function sitesShown(view: Pick<SitesView, 'sites' | 'default'>, chosen: string[] | null): string[] {
  const ids = view.sites.map((s) => s.id);
  const left = ids.filter((id) => chosen?.includes(id));
  if (left.length) return left;
  const fallback = ids.find((id) => id === view.default) ?? ids.at(0);
  return fallback === undefined ? [] : [fallback];
}
