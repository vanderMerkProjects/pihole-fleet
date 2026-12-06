// Search Lists: one instance's matches, with group names, and its adlist
// matches grouped by list.

import type { InstanceListSearch, ListSearchEntry, ListSearchList, PiGroup, PiSearch } from '../../shared/types.js';
import { groupNames, idsToNames, listKey } from './diff.js';

export function instanceSearch(instance: string, search: PiSearch, groups: PiGroup[]): InstanceListSearch {
  const names = groupNames(groups);

  // A partial search can return a regex twice: once because its text
  // contains the term, once because it matches it.
  const seen = new Set<number>();
  const entries: ListSearchEntry[] = [];
  for (const d of search.domains) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    entries.push({
      domain: d.domain,
      type: d.type,
      kind: d.kind,
      comment: d.comment,
      enabled: d.enabled,
      groups: idsToNames(d.groups, names),
    });
  }

  // Pi-hole returns one row per matching gravity entry, so a list that holds
  // several matches (a partial search, or a domain and its ABP pattern)
  // comes back several times.
  const lists = new Map<string, ListSearchList>();
  for (const g of search.gravity) {
    const key = listKey(g);
    const list = lists.get(key);
    if (list) {
      if (!list.domains.includes(g.domain)) list.domains.push(g.domain);
      continue;
    }
    lists.set(key, {
      address: g.address,
      type: g.type,
      comment: g.comment,
      enabled: g.enabled,
      groups: idsToNames(g.groups, names),
      domains: [g.domain],
    });
  }

  // Pi-hole counts that regex twice too. Its count only matters when it left
  // matches out; otherwise what it returned, without the repeats, is all.
  const truncated = search.total > search.returned;
  return {
    instance,
    entries,
    lists: [...lists.values()],
    total: truncated ? search.total : entries.length + search.gravity.length,
    truncated,
  };
}
