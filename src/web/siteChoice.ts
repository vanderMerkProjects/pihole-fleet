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

// Whether an empty stored selection stands for every instance, as the server
// decides it (Sites.limited): only while the original site is the only one and
// holds them all. Sites without instances count too.
export function emptyMeansAll(view: Pick<SitesView, 'sites' | 'original'> & { instances: { site: string | null }[] }): boolean {
  return view.sites.length === 1 && view.sites[0]?.id === view.original && view.instances.every((i) => i.site !== null);
}
