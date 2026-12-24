import { createContext, useCallback, useContext, useMemo } from 'react';
import type { SitesView } from '../shared/types.js';
import { getJson } from './api';
import { emptyMeansAll } from './siteChoice';

export interface Instance {
  name: string;
  url: string;
  // null: not in any site yet.
  site: string | null;
}

export type Site = SitesView['sites'][number];

export interface FleetView {
  instances: Instance[];
  sites: Site[];
  original: string | null;
  compareAcross: boolean;
  // The ids of the sites chosen at the top of the page.
  selected: string[];
}

export const FleetContext = createContext<FleetView>({ instances: [], sites: [], original: null, compareAcross: false, selected: [] });
// The site ids a part of the page is about; null outside such a part (admin
// pages and sync jobs), where every instance counts.
export const ScopeContext = createContext<string[] | null>(null);

export const useFleet = () => useContext(FleetContext);

// The instances this part of the page is about.
export function useInstances(): Instance[] {
  const { instances } = useFleet();
  const scope = useContext(ScopeContext);
  return useMemo(() => (scope ? instances.filter((i) => i.site !== null && scope.includes(i.site)) : instances), [instances, scope]);
}

// The instances of every chosen site, also in a part of the page about one.
export function useViewedInstances(): Instance[] {
  const { instances, selected } = useFleet();
  const everything = useContext(ScopeContext) === null;
  return useMemo(
    () => (everything ? instances : instances.filter((i) => i.site !== null && selected.includes(i.site))),
    [instances, selected, everything]
  );
}

// Reads from the instances this part of the page is about, and contacts no
// others.
export function useSiteGet(): <T>(path: string) => Promise<T> {
  const ids = useContext(ScopeContext)?.join(',');
  return useCallback(
    <T,>(path: string) => getJson<T>(ids ? `${path}${path.includes('?') ? '&' : '?'}site=${encodeURIComponent(ids)}` : path),
    [ids]
  );
}

// Whether an empty selection means one site's instances instead of all of
// them, so forms show and send the names.
export const useNamedSelection = () => !emptyMeansAll(useFleet());
