import { createContext, useContext } from 'react';

export interface Instance {
  name: string;
  url: string;
  // null: not in any site yet.
  site: string | null;
}

export const InstancesContext = createContext<Instance[]>([]);
export const useInstances = () => useContext(InstancesContext);

// Whether the instances are spread over sites. An empty selection then means
// one site's instances, so forms show and send the names instead.
export const useSeveralSites = () => new Set(useInstances().map((i) => i.site ?? `instance:${i.name}`)).size > 1;
